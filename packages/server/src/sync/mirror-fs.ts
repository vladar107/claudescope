/**
 * Mirror-side file operations for the sync download.
 *
 *   mirror/<machineId>/machine.json            `{ id, name }`, read by the indexer
 *   mirror/<machineId>/<agent>/<root>/...      a connector root's shape
 *   mirror/<machineId>/.staging/               files being assembled, random names
 *   mirror/<machineId>/.sync-state.json        what the last passes applied
 *
 * A connector never sees a partial file: each one is assembled in `.staging`,
 * verified against the manifest, and renamed into place. The indexer reads
 * only `machine.json` and connector dirs, and connector ids never start with
 * `.`, so staging and state stay invisible to it. Everything here is created
 * owner-only.
 */

import { createHash, randomBytes, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  statfs,
  unlink,
  utimes,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { STATE_DIR_MODE, STATE_FILE_MODE, ensureStateDir } from '../config.js';
import { connectors } from '../connectors/registry.js';
import { supportsSync } from '../data/agent-capabilities.js';
import { mirrorHome } from '../machine.js';
import { MAX_MACHINE_NAME } from '../settings.js';
import { isSafeRelPath, isSegmentId, type ManifestFile } from './format.js';

const STAGING_DIR_NAME = '.staging';
export const STATE_FILE_NAME = '.sync-state.json';
const MACHINE_FILE_NAME = 'machine.json';
const SYNC_STATE_SCHEMA = 1;
/** The names {@link writeAtomic} stages under; one left behind by a crash is swept at the next pass. */
const TEMP_FILE_RE = /^\.[0-9a-f]{16}\.tmp$/;

const SHA256_RE = /^[0-9a-f]{64}$/;

/** Synced connector id → its source-root names: the only `<agent>/<root>` dirs a pull writes or prunes. */
export type KnownRoots = ReadonlyMap<string, ReadonlySet<string>>;

export function syncedRoots(): KnownRoots {
  return new Map(
    connectors.filter((c) => supportsSync(c.id)).map((c) => [c.id, new Set(c.roots().map((r) => r.name))]),
  );
}

/** Names what this reader mirrors; a change means files it used to ignore may now be wanted. */
export function readerFingerprint(known: KnownRoots): string {
  return [...known]
    .flatMap(([agent, roots]) => [...roots].map((root) => `${agent}/${root}`))
    .sort()
    .join(',');
}

/** The manifest's collision key: case- and Unicode-form-insensitive, as on APFS/NTFS. */
export function mirrorKey(agent: string, root: string, relPath: string): string {
  return `${agent}/${root}/${relPath}`.normalize('NFC').toLowerCase();
}

/** Where a manifest file lands, without any safety check (see {@link resolveTarget}). */
export function mirrorPath(machineDir: string, file: Pick<ManifestFile, 'agent' | 'root' | 'relPath'>): string {
  return join(machineDir, file.agent, file.root, ...file.relPath.split('/'));
}

/** A mirror path that must not be written through: a symlink, or a non-directory where a dir belongs. */
export class UnsafeMirrorPathError extends Error {
  constructor(detail: string) {
    super(`Refusing to write through ${detail}`);
    this.name = 'UnsafeMirrorPathError';
  }
}

/** A staged file whose bytes differ from what the manifest promised. */
export class MirrorHashMismatchError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'MirrorHashMismatchError';
  }
}

type EntryKind = 'missing' | 'dir' | 'symlink' | 'other';

async function entryKind(path: string): Promise<EntryKind> {
  try {
    const s = await lstat(path);
    if (s.isSymbolicLink()) return 'symlink';
    return s.isDirectory() ? 'dir' : 'other';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    throw err;
  }
}

/** `mirrorDir` and the machine dir, where they exist, must be real directories. */
export async function assertMachineDirSafe(mirrorDir: string, machineId: string): Promise<void> {
  for (const dir of [mirrorDir, join(mirrorDir, machineId)]) {
    const kind = await entryKind(dir);
    if (kind === 'missing') return;
    if (kind !== 'dir') throw new UnsafeMirrorPathError(`${dir}: not a real directory`);
  }
}

export type Target =
  /** Not a synced connector's root (a newer writer): the file is ignored. */
  | { kind: 'ignored' }
  | { kind: 'ready'; path: string }
  /** A file sits where a directory belongs, or a directory where the file belongs: rename after the prune. */
  | { kind: 'blocked'; path: string };

/**
 * Where `file` lands in `machineId`'s mirror, checked: the agent and root must
 * be known, the path must stay inside `<agent>/<root>/`, and every existing
 * component from `mirrorDir` down must be a real directory. A symlink anywhere
 * on the way throws {@link UnsafeMirrorPathError}; a regular file in the way
 * of a directory below the root reads as `blocked` (the prune removes it).
 */
export async function resolveTarget(
  mirrorDir: string,
  machineId: string,
  file: Pick<ManifestFile, 'agent' | 'root' | 'relPath'>,
  known: KnownRoots,
): Promise<Target> {
  if (!known.get(file.agent)?.has(file.root)) return { kind: 'ignored' };
  if (!isSafeRelPath(file.relPath)) throw new UnsafeMirrorPathError(`unsafe path ${JSON.stringify(file.relPath)}`);
  const machineDir = join(mirrorDir, machineId);
  const rootDir = join(machineDir, file.agent, file.root);
  const path = mirrorPath(machineDir, file);
  // isSafeRelPath already rules this out; checked again because a miss here writes outside the mirror.
  const rel = relative(rootDir, path);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || !path.startsWith(rootDir + sep)) {
    throw new UnsafeMirrorPathError(`a path outside its root: ${JSON.stringify(file.relPath)}`);
  }
  for (const dir of [mirrorDir, machineDir, join(machineDir, file.agent), rootDir]) {
    const kind = await entryKind(dir);
    if (kind === 'missing') return { kind: 'ready', path };
    if (kind !== 'dir') throw new UnsafeMirrorPathError(`${dir}: not a real directory`);
  }
  let dir = rootDir;
  for (const part of file.relPath.split('/').slice(0, -1)) {
    dir = join(dir, part);
    const kind = await entryKind(dir);
    if (kind === 'missing') return { kind: 'ready', path };
    if (kind === 'symlink') throw new UnsafeMirrorPathError(`${dir}: a symlink`);
    if (kind === 'other') return { kind: 'blocked', path };
  }
  return (await entryKind(path)) === 'dir' ? { kind: 'blocked', path } : { kind: 'ready', path };
}

/** Create one directory owner-only; an existing one must be a real directory. */
async function mkdirOwnerOnly(dir: string): Promise<void> {
  try {
    await mkdir(dir, { mode: STATE_DIR_MODE });
    await chmod(dir, STATE_DIR_MODE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if ((await entryKind(dir)) !== 'dir') throw new UnsafeMirrorPathError(`${dir}: not a real directory`);
  }
}

/** Create the machine dir (and `mirrorDir`) owner-only. */
export async function ensureMachineDir(mirrorDir: string, machineId: string): Promise<string> {
  await assertMachineDirSafe(mirrorDir, machineId);
  ensureStateDir(mirrorDir);
  const machineDir = join(mirrorDir, machineId);
  await mkdirOwnerOnly(machineDir);
  return machineDir;
}

function stagingDir(machineDir: string): string {
  return join(machineDir, STAGING_DIR_NAME);
}

/** Remove the staging dir and everything in it (a symlink in its place is removed, not followed). */
export async function clearStaging(machineDir: string): Promise<void> {
  await rm(stagingDir(machineDir), { recursive: true, force: true });
}

/** Delete atomic-write temp files a crash left at the machine dir's top level. */
export async function sweepTempFiles(machineDir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(machineDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && TEMP_FILE_RE.test(entry.name)) await unlink(join(machineDir, entry.name)).catch(() => undefined);
  }
}

export async function ensureStaging(machineDir: string): Promise<string> {
  const dir = stagingDir(machineDir);
  await mkdirOwnerOnly(dir);
  return dir;
}

/** A mirror file's stat as recorded after its rename; a copy that no longer matches is fetched again. */
export interface FileStat {
  size: number;
  mtimeMs: number;
}

/** Whether `path` is a regular file with exactly this size and mtime. */
export async function statMatches(path: string, expected: FileStat): Promise<boolean> {
  try {
    const s = await lstat(path);
    return s.isFile() && s.size === expected.size && s.mtimeMs === expected.mtimeMs;
  } catch {
    return false;
  }
}

/** Give a mirror file a new source mtime (its bytes unchanged) and return its stat. */
export async function setMtime(path: string, mtimeMs: number): Promise<FileStat> {
  const mtime = mtimeMs / 1000;
  await utimes(path, mtime, mtime);
  const s = await lstat(path);
  return { size: s.size, mtimeMs: s.mtimeMs };
}

/**
 * A file being assembled in staging under a random name, hashed as it is
 * written. {@link finish} checks it against the manifest, fsyncs it, and gives
 * it the source mtime; {@link commitStaged} then renames it into place.
 */
export class StagedFile {
  readonly #fh: FileHandle;
  readonly #hash: Hash = createHash('sha256');
  #size = 0;

  private constructor(
    readonly path: string,
    fh: FileHandle,
  ) {
    this.#fh = fh;
  }

  static async create(staging: string): Promise<StagedFile> {
    const path = join(staging, randomBytes(16).toString('hex'));
    return new StagedFile(path, await open(path, 'wx', STATE_FILE_MODE));
  }

  /** sha256 of the bytes written so far, leaving the running hash open. */
  digestSoFar(): string {
    return this.#hash.copy().digest('hex');
  }

  async write(data: Uint8Array): Promise<void> {
    for (let off = 0; off < data.byteLength; ) {
      const { bytesWritten } = await this.#fh.write(data, off, data.byteLength - off);
      off += bytesWritten;
    }
    this.#hash.update(data);
    this.#size += data.byteLength;
  }

  /** Copy `size` bytes of an existing file (the mirror copy a tail-append extends). */
  async copyFrom(path: string, size: number): Promise<void> {
    if (size === 0) return;
    for await (const chunk of createReadStream(path, { start: 0, end: size - 1 })) {
      await this.write(chunk as Buffer);
    }
    if (this.#size !== size) throw new MirrorHashMismatchError(`${path} is shorter than recorded`);
  }

  /** Verify against the manifest entry, fsync, close, and set the source mtime. */
  async finish(expected: Pick<ManifestFile, 'size' | 'sha256' | 'mtimeMs'>): Promise<void> {
    if (this.#size !== expected.size) {
      throw new MirrorHashMismatchError(`assembled ${this.#size} bytes, the manifest says ${expected.size}`);
    }
    if (this.#hash.digest('hex') !== expected.sha256) {
      throw new MirrorHashMismatchError('assembled file does not match its sha256');
    }
    await this.#fh.sync();
    await this.#fh.close();
    const mtime = expected.mtimeMs / 1000;
    await utimes(this.path, mtime, mtime);
  }

  /** Best-effort: close and delete. */
  async discard(): Promise<void> {
    await this.#fh.close().catch(() => undefined);
    await unlink(this.path).catch(() => undefined);
  }
}

/**
 * Rename a finished staged file onto `target` (a `ready` {@link Target}),
 * creating its missing parent dirs owner-only from `mirrorDir` down. Returns
 * the stat of the file in place.
 */
export async function commitStaged(mirrorDir: string, staged: string, target: string): Promise<FileStat> {
  let dir = mirrorDir;
  for (const part of relative(mirrorDir, dirname(target)).split(sep)) {
    dir = join(dir, part);
    await mkdirOwnerOnly(dir);
  }
  await rename(staged, target);
  const s = await lstat(target);
  return { size: s.size, mtimeMs: s.mtimeMs };
}

/**
 * Delete every entry under the machine's known `<agent>/<root>` dirs that
 * `keep` does not name, then the dirs left empty below each root. `keep` maps
 * a manifest file's {@link mirrorKey} to its exact mirror path: an entry whose
 * name differs from it only by case or Unicode form is kept when it is the
 * same file (APFS resolved the new name onto it), so a case-only rename never
 * deletes the file just written. The root dirs themselves, staging, the state
 * file, and dirs of unknown agents are never touched; symlinks are removed,
 * never followed. Returns the number of entries deleted.
 */
export async function pruneMirror(machineDir: string, known: KnownRoots, keep: ReadonlyMap<string, string>): Promise<number> {
  let pruned = 0;

  const kept = async (key: string, path: string): Promise<boolean> => {
    const exact = keep.get(key);
    if (exact === undefined) return false;
    if (exact === path) return true;
    try {
      const [a, b] = await Promise.all([lstat(path), lstat(exact)]);
      return a.dev === b.dev && a.ino === b.ino;
    } catch {
      return false;
    }
  };

  const walk = async (agent: string, root: string, dir: string, rel: string): Promise<boolean> => {
    const entries = await readdir(dir, { withFileTypes: true });
    let remaining = entries.length;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (await walk(agent, root, path, relPath)) {
          await rmdir(path);
          remaining--;
        }
        continue;
      }
      if (await kept(mirrorKey(agent, root, relPath), path)) continue;
      await unlink(path);
      pruned++;
      remaining--;
    }
    return remaining === 0;
  };

  for (const [agent, roots] of known) {
    if ((await entryKind(join(machineDir, agent))) !== 'dir') continue;
    for (const root of roots) {
      const rootDir = join(machineDir, agent, root);
      if ((await entryKind(rootDir)) === 'dir') await walk(agent, root, rootDir, '');
    }
  }
  return pruned;
}

/** One mirror file as last applied. */
export interface MirrorFileState extends FileStat {
  agent: string;
  root: string;
  relPath: string;
  sha256: string;
  /** The manifest's `mtimeMs`; the stat's `mtimeMs` is the copy's, as the filesystem stored it. */
  sourceMtimeMs: number;
  /** Segment ids, in order: a prefix of the next manifest's list means a tail-append. */
  segments: string[];
}

/**
 * A machine's sync state. `seq` and `etag` belong to the last fully applied
 * manifest and are written last; `files` is updated as each file lands.
 */
export interface SyncState {
  schema: number;
  fingerprint: string;
  seq: number | null;
  etag: string | null;
  /** By {@link mirrorKey}. */
  files: Record<string, MirrorFileState>;
}

export function emptySyncState(fingerprint: string): SyncState {
  return { schema: SYNC_STATE_SCHEMA, fingerprint, seq: null, etag: null, files: {} };
}

function parseFileState(key: string, v: unknown): MirrorFileState | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const { agent, root, relPath, sha256, sourceMtimeMs, segments, size, mtimeMs } = o;
  if (typeof agent !== 'string' || typeof root !== 'string' || !isSafeRelPath(relPath)) return null;
  if (mirrorKey(agent, root, relPath) !== key) return null;
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) return null;
  if (!Array.isArray(segments) || !segments.every((s) => typeof s === 'string' && isSegmentId(s))) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return null;
  if (typeof sourceMtimeMs !== 'number' || !Number.isFinite(sourceMtimeMs)) return null;
  return { agent, root, relPath, sha256, sourceMtimeMs, segments: segments as string[], size, mtimeMs };
}

/**
 * Read a machine's sync state. A missing or unparseable file, or an unknown
 * schema version, reads as empty (a full pass). A different reader
 * fingerprint keeps the files and `seq` but drops the ETag, so the manifest
 * is fetched again while unchanged files are still spared.
 */
export async function readSyncState(machineDir: string, fingerprint: string): Promise<SyncState> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(machineDir, STATE_FILE_NAME), 'utf8'));
  } catch {
    return emptySyncState(fingerprint);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return emptySyncState(fingerprint);
  const o = raw as Record<string, unknown>;
  if (o.schema !== SYNC_STATE_SCHEMA) return emptySyncState(fingerprint);
  const seq = o.seq === null ? null : o.seq;
  if (seq !== null && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)) {
    return emptySyncState(fingerprint);
  }
  if (o.etag !== null && typeof o.etag !== 'string') return emptySyncState(fingerprint);
  if (typeof o.files !== 'object' || o.files === null || Array.isArray(o.files)) return emptySyncState(fingerprint);
  const files: Record<string, MirrorFileState> = {};
  for (const [key, value] of Object.entries(o.files)) {
    const entry = parseFileState(key, value);
    if (!entry) return emptySyncState(fingerprint);
    files[key] = entry;
  }
  const sameReader = o.fingerprint === fingerprint;
  return {
    schema: SYNC_STATE_SCHEMA,
    fingerprint,
    seq,
    etag: sameReader ? (o.etag as string | null) : null,
    files,
  };
}

/** Write `content` to `path` through an fsynced temp file in the same dir and a rename. */
async function writeAtomic(path: string, content: string): Promise<void> {
  const tmp = join(dirname(path), `.${randomBytes(8).toString('hex')}.tmp`);
  const fh = await open(tmp, 'wx', STATE_FILE_MODE);
  try {
    await fh.writeFile(content, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/**
 * The in-memory sync state of one machine's pass, written back at most once
 * per {@link batchMs} while files land, and on {@link flush}. Writes never
 * overlap: a change during a write is written once more after it, serialised
 * at that point. A crash costs at most one batch.
 */
export class SyncStateBook {
  #dirty = false;
  #lastWrite: number;
  #running: Promise<void> | undefined;
  #error: unknown;

  constructor(
    readonly machineDir: string,
    readonly state: SyncState,
    readonly batchMs = 5_000,
    private readonly now: () => number = Date.now,
  ) {
    this.#lastWrite = now();
  }

  record(key: string, entry: MirrorFileState): void {
    this.state.files[key] = entry;
    this.#changed();
  }

  forget(key: string): void {
    if (!(key in this.state.files)) return;
    delete this.state.files[key];
    this.#changed();
  }

  /** Mark a manifest fully applied. Call after the prune and the deferred renames. */
  commit(seq: number, etag: string | null): void {
    this.state.seq = seq;
    this.state.etag = etag;
    this.#changed();
  }

  /**
   * Write any unwritten change, waiting for a write in flight. Rejects when
   * the last write failed; each write carries the whole state, so a later
   * success clears an earlier failure.
   */
  async flush(): Promise<void> {
    // A drain that already left its loop may still be the running one; a change made since stays dirty.
    while (this.#dirty || this.#running) await this.#pump();
    if (this.#error !== undefined) throw this.#error;
  }

  #changed(): void {
    this.#dirty = true;
    if (this.now() - this.#lastWrite >= this.batchMs) this.#pump().catch(() => undefined);
  }

  #pump(): Promise<void> {
    this.#running ??= this.#drain().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #drain(): Promise<void> {
    while (this.#dirty) {
      this.#dirty = false;
      this.#lastWrite = this.now();
      try {
        await writeAtomic(join(this.machineDir, STATE_FILE_NAME), `${JSON.stringify(this.state)}\n`);
        this.#error = undefined;
      } catch (err) {
        this.#error = err;
      }
    }
  }
}

/**
 * Write the machine's `machine.json` as `{ id, name, home? }`, atomically and
 * only when its content changes. The name is capped as the reader caps it, and
 * a home the reader would reject is left out, so the file always stays under
 * the reader's size limit. Returns whether it wrote.
 */
export async function writeMachineFile(
  machineDir: string,
  machine: { id: string; name: string; home?: string },
): Promise<boolean> {
  const path = join(machineDir, MACHINE_FILE_NAME);
  const content = `${JSON.stringify({
    id: machine.id,
    name: [...machine.name].slice(0, MAX_MACHINE_NAME).join(''),
    home: mirrorHome(machine.home),
  })}\n`;
  try {
    if ((await readFile(path, 'utf8')) === content) return false;
  } catch {
    /* missing or unreadable: write it */
  }
  await writeAtomic(path, content);
  return true;
}

/** Free bytes for an unprivileged writer on the filesystem holding `path` (or its nearest existing ancestor). */
export async function freeBytes(path: string): Promise<number> {
  for (let p = path; ; p = dirname(p)) {
    try {
      const s = await statfs(p);
      return s.bavail * s.bsize;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(p) === p) throw err;
    }
  }
}
