import { constants, copyFileSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CLAUDESCOPE_HOME, ensureStateDir } from '../config.js';
import { isAbsent } from './source-files.js';

const CACHE_DIR = join(CLAUDESCOPE_HOME, 'cache');
const COPY_PREFIX = 'db-copy-';
const COPY_ATTEMPTS = 3;
const LEFTOVER_AGE_MS = 60 * 60 * 1000;

const versionOf = (path: string): string => {
  const { ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return [ino, size, mtimeNs, ctimeNs].join(':');
};

function copyInto(dir: string, path: string): string {
  const copy = join(dir, 'copy.db');
  for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt++) {
    const before = versionOf(path);
    copyFileSync(path, copy, constants.COPYFILE_FICLONE);
    for (const suffix of ['-wal', '-journal']) {
      rmSync(copy + suffix, { force: true });
      try {
        copyFileSync(path + suffix, copy + suffix, constants.COPYFILE_FICLONE);
      } catch (err) {
        if (!isAbsent(err)) throw err;
      }
    }
    // The log and the journal fit only the state of the database that they were copied with.
    if (versionOf(path) === before) return copy;
  }
  throw new Error('the database changed while it was copied');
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

/**
 * Reads another app's SQLite database, also while the app runs. It reads a copy, because SQLite creates, changes or
 * deletes files beside a database even when it opens it read-only. Each call copies the whole database and blocks
 * meanwhile, so the caller limits how often it reads a large one. Throws when it cannot be read.
 */
export function readForeignDatabase<T>(path: string, read: (db: DatabaseSync) => T): T {
  const source = realpathSync(path);
  ensureStateDir(CACHE_DIR);
  removeLeftovers();
  const dir = mkdtempSync(join(CACHE_DIR, COPY_PREFIX));
  try {
    // Not read-only: SQLite must be able to roll back a transaction that was open when it was copied.
    const db = new DatabaseSync(copyInto(dir, source));
    try {
      db.exec('PRAGMA query_only = 1');
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
