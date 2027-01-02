import { execFileSync } from 'node:child_process';
import { constants, copyFileSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CLAUDESCOPE_HOME, ensureStateDir } from '../config.js';
import { isAbsent } from './source-files.js';

const CACHE_DIR = join(CLAUDESCOPE_HOME, 'cache');
const COPY_PREFIX = 'db-copy-';
const COPY_ATTEMPTS = 3;
const LEFTOVER_AGE_MS = 60 * 60 * 1000;
const LARGE_BYTES = 16 << 20;
const PAUSE_FACTOR = 20;
const IDLE_MS = 60_000;

class ChangedWhileCopied extends Error {}

const versionOf = (path: string): string => {
  const { ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return [ino, size, mtimeNs, ctimeNs].join(':');
};

function copyFile(from: string, to: string): void {
  // Node never clones on macOS: it took seconds for 2 GB, and a clone takes milliseconds.
  if (process.platform === 'darwin' && statSync(from).size > LARGE_BYTES) {
    try {
      execFileSync('/bin/cp', ['-c', from, to], { stdio: 'ignore' });
      return;
    } catch {}
  }
  copyFileSync(from, to, constants.COPYFILE_FICLONE);
}

function copyInto(dir: string, path: string): string {
  const copy = join(dir, 'copy.db');
  for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt++) {
    const before = versionOf(path);
    rmSync(copy, { force: true });
    copyFile(path, copy);
    for (const suffix of ['-wal', '-journal']) {
      rmSync(copy + suffix, { force: true });
      try {
        copyFile(path + suffix, copy + suffix);
      } catch (err) {
        if (!isAbsent(err)) throw err;
      }
    }
    // The log and the journal fit only the state of the database that they were copied with.
    if (versionOf(path) === before) return copy;
  }
  throw new ChangedWhileCopied('the database changed while it was copied');
}

/** A process that is killed while it reads leaves its copy behind. */
function removeLeftovers(): void {
  for (const name of readdirSync(CACHE_DIR)) {
    if (!name.startsWith(COPY_PREFIX)) continue;
    const dir = join(CACHE_DIR, name);
    try {
      if (Date.now() - statSync(dir).mtimeMs > LEFTOVER_AGE_MS) rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

interface OpenCopy {
  db: DatabaseSync;
  close(): void;
}

function openCopy(path: string): OpenCopy {
  const source = realpathSync(path);
  ensureStateDir(CACHE_DIR);
  removeLeftovers();
  const dir = mkdtempSync(join(CACHE_DIR, COPY_PREFIX));
  let db: DatabaseSync | undefined;
  const close = (): void => {
    try {
      db?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    // Not read-only: SQLite must be able to roll back a transaction that was open when it was copied.
    db = new DatabaseSync(copyInto(dir, source));
    db.exec('PRAGMA query_only = 1');
    return { db, close };
  } catch (err) {
    close();
    throw err;
  }
}

/**
 * Reads another app's SQLite database, also while the app runs. It reads a copy, because SQLite creates, changes or
 * deletes files beside a database even when it opens it read-only. Each call copies the whole database and blocks
 * meanwhile, so the caller limits how often it reads a large one. Throws when it cannot be read.
 */
export function readForeignDatabase<T>(path: string, read: (db: DatabaseSync) => T): T {
  const copy = openCopy(path);
  try {
    return read(copy.db);
  } finally {
    copy.close();
  }
}

interface SharedCopy {
  version: string;
  /** Null after a failure that took long, which `error` then repeats. */
  copy: OpenCopy | null;
  error?: unknown;
  staleUntil: number;
  idle: NodeJS.Timeout;
}

const sharedCopies = new Map<string, SharedCopy>();
let closesAtExit = false;

function dropSharedCopy(path: string): void {
  const shared = sharedCopies.get(path);
  if (!shared) return;
  sharedCopies.delete(path);
  clearTimeout(shared.idle);
  // Runs in a timer too, where a throw ends the server. What stays is removed as a leftover.
  try {
    shared.copy?.close();
  } catch {}
}

export function closeSharedCopies(): void {
  for (const path of [...sharedCopies.keys()]) dropSharedCopy(path);
}

const isPaused = (shared: SharedCopy): boolean => performance.now() < shared.staleUntil;

/** Throws when the database is missing. */
function sourceVersion(path: string): { version: string; bytes: number } {
  const source = realpathSync(path);
  let version = versionOf(source);
  let bytes = statSync(source).size;
  for (const suffix of ['-wal', '-journal']) {
    version += '|';
    try {
      version += versionOf(source + suffix);
      bytes += statSync(source + suffix).size;
    } catch (err) {
      if (!isAbsent(err)) throw err;
    }
  }
  return { version, bytes };
}

/** The state that `readSharedCopy` reads now. Throws when the database is missing. */
export function sharedCopyVersion(path: string): string {
  const { version } = sourceVersion(path);
  const shared = sharedCopies.get(path);
  return shared && isPaused(shared) ? shared.version : version;
}

function renewSharedCopy(path: string): SharedCopy {
  const { version, bytes } = sourceVersion(path);
  const start = performance.now();
  let next: Pick<SharedCopy, 'version' | 'copy' | 'error'>;
  try {
    next = { version, copy: openCopy(path) };
  } catch (error) {
    const last = sharedCopies.get(path);
    // A busy app must not take away the sessions that could be read before.
    if (error instanceof ChangedWhileCopied && last?.copy) {
      next = { version: last.version, copy: last.copy };
      last.copy = null;
    } else {
      next = { version, copy: null, error };
    }
  }
  const end = performance.now();
  // A running app changes its database at every step, so an expensive copy serves for a while.
  const pauseMs = bytes > LARGE_BYTES ? (end - start) * PAUSE_FACTOR : 0;
  dropSharedCopy(path);
  if (!closesAtExit) process.once('exit', closeSharedCopies);
  closesAtExit = true;
  // It outlives the pause, because it still serves when the next copy fails.
  const idle = setTimeout(() => dropSharedCopy(path), IDLE_MS + pauseMs).unref();
  const shared = { ...next, staleUntil: end + pauseMs, idle };
  sharedCopies.set(path, shared);
  return shared;
}

/**
 * As `readForeignDatabase`, for a database that is large and read often. All reads share one copy until the database
 * changes, and a copy that took long is used for some time after that. An unused copy is deleted. `version` is the
 * state that the copy has.
 */
export function readSharedCopy<T>(path: string, read: (db: DatabaseSync, version: string) => T): T {
  const version = sharedCopyVersion(path);
  let shared = sharedCopies.get(path);
  if (!shared || (!isPaused(shared) && (!shared.copy || shared.version !== version))) shared = renewSharedCopy(path);
  if (!shared.copy) throw shared.error;
  shared.idle.refresh();
  try {
    return read(shared.copy.db, shared.version);
  } catch (err) {
    if (!isPaused(shared)) dropSharedCopy(path);
    throw err;
  }
}
