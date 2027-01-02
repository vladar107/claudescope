import { constants as bufferLimits } from 'node:buffer';
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { constants as zlibConstants, zstdDecompress, zstdDecompressSync } from 'node:zlib';
import { isAbsent, statSource } from '../source-files.js';
import type { CompressedFile, DiscoveredFile, ReportUnreadable } from '../types.js';

// Codex compresses a rollout that is a week old to `<name>.jsonl.zst`, and restores the `.jsonl` when the session
// continues. Both keep its mtime. Everywhere else a rollout has its `.jsonl` path and the size of its content, so
// that the index and sync see no change.
//
// `codex archive` moves a rollout into one flat folder beside `sessions/`, and `codex unarchive` moves it back to the
// folder of the date in its name. So that the session stays the same one, it keeps its path below `sessions/`.
const COMPRESSED_SUFFIX = '.zst';
const ARCHIVE_DIR = 'archived_sessions';
const ROLLOUT_NAME = /^(rollout-.*\.jsonl)(?:\.zst)?$/;

/** The `.jsonl` name of a rollout file, or null for any other file. */
export function rolloutName(fileName: string): string | null {
  return ROLLOUT_NAME.exec(fileName)?.[1] ?? null;
}

export function sessionIdFromPath(path: string): string {
  const name = basename(path);
  const m =
    name.match(/^rollout-\d{4}(?:-\d\d){2}T\d\d(?:-\d\d){2}-(.+)\.jsonl$/) ??
    name.match(/rollout-.*-([0-9a-f-]{36})\.jsonl$/i);
  return m?.[1] ?? name.replace(/\.jsonl$/, '');
}

export const archiveDirOf = (sessionsDir: string): string => join(dirname(sessionsDir), ARCHIVE_DIR);

/** The path that an archived rollout had, or null when its name has no date. */
export function unarchivedPath(sessionsDir: string, name: string): string | null {
  const date = /^rollout-(\d{4})-(\d\d)-(\d\d)T/.exec(name);
  return date && join(sessionsDir, date[1]!, date[2]!, date[3]!, name);
}

function archivedPath(path: string): string | null {
  const name = basename(path);
  const sessionsDir = dirname(dirname(dirname(dirname(path))));
  return unarchivedPath(sessionsDir, name) === path ? join(archiveDirOf(sessionsDir), name) : null;
}

const isCompressed = (stored: string): boolean => stored.endsWith(COMPRESSED_SUFFIX);

/**
 * Where a rollout can be, in the order in which to look. Codex reads the `.jsonl` when both forms exist. It writes the
 * new file before it deletes the old one, so a last look finds a rollout that was restored meanwhile.
 */
function* placesOf(path: string): Generator<string> {
  yield path;
  yield path + COMPRESSED_SUFFIX;
  const archived = archivedPath(path);
  if (archived) {
    yield archived;
    yield archived + COMPRESSED_SUFFIX;
  }
  yield path;
  if (archived) yield path + COMPRESSED_SUFFIX;
}

/** Calls `read` with the file that holds the rollout now. */
function withStored<T>(path: string, read: (stored: string, compressed: boolean) => T): T {
  let absent: unknown;
  for (const stored of placesOf(path)) {
    try {
      return read(stored, isCompressed(stored));
    } catch (err) {
      if (!isAbsent(err)) throw err;
      absent = err;
    }
  }
  throw absent;
}

interface FrameHeader {
  length: number;
  contentSize: number | null;
  hasChecksum: boolean;
}

const MAX_HEADER_BYTES = 18;

/** See RFC 8878, section 3.1.1. Null when the bytes do not start a zstd frame. */
function frameHeader(bytes: Buffer): FrameHeader | null {
  if (bytes.length < 6 || bytes.readUInt32LE(0) !== 0xfd2fb528) return null;
  const descriptor = bytes[4]!;
  const isSingleSegment = (descriptor & 0x20) !== 0;
  const sizeAt = 5 + (isSingleSegment ? 0 : 1) + [0, 1, 2, 4][descriptor & 3]!;
  const sizeBytes = [isSingleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6]!;
  const length = sizeAt + sizeBytes;
  if (bytes.length < length) return null;
  let contentSize: number | null = null;
  if (sizeBytes === 8) contentSize = Number(bytes.readBigUInt64LE(sizeAt));
  else if (sizeBytes > 0) contentSize = bytes.readUIntLE(sizeAt, sizeBytes) + (sizeBytes === 2 ? 256 : 0);
  return { length, contentSize, hasChecksum: (descriptor & 4) !== 0 };
}

function blockAt(packed: Buffer, at: number): { end: number; isLast: boolean } {
  const header = packed.readUIntLE(at, 3);
  const isRepeatedByte = ((header >> 1) & 3) === 1;
  return { end: at + 3 + (isRepeatedByte ? 1 : header >> 3), isLast: (header & 1) === 1 };
}

/** Node 22.15 decodes a cut frame up to the cut, without an error. */
function isOneWholeFrame(packed: Buffer): boolean {
  const header = frameHeader(packed);
  if (!header) return false;
  for (let at = header.length; at + 3 <= packed.length; ) {
    const block = blockAt(packed, at);
    if (block.isLast) return block.end + (header.hasChecksum ? 4 : 0) === packed.length;
    at = block.end;
  }
  return false;
}

function assertWhole(packed: Buffer): Buffer {
  if (!isOneWholeFrame(packed)) throw new Error('the compressed rollout is damaged');
  return packed;
}

// A longer one would not fit into a string.
const unpackLimit = { maxOutputLength: bufferLimits.MAX_STRING_LENGTH };
const unpackAsync = promisify(zstdDecompress);

/** Throws when the rollout cannot be read in full. */
export function readRollout(path: string): string {
  return withStored(path, (stored, compressed) =>
    compressed
      ? zstdDecompressSync(assertWhole(readFileSync(stored)), unpackLimit).toString('utf8')
      : readFileSync(stored, 'utf8'),
  );
}

function readAt(fd: number, length: number, position: number): Buffer {
  const buf = Buffer.alloc(length);
  return buf.subarray(0, readSync(fd, buf, 0, length, position));
}

function withFile<T>(path: string, use: (fd: number) => T): T {
  const fd = openSync(path, 'r');
  try {
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

const LINE_CHUNK = 64 * 1024;
const LINE_CAP = 1024 * 1024;
const BLOCK_CAP = 128 * 1024;

function plainFirstLine(path: string): string {
  return withFile(path, (fd) => {
    let acc = '';
    for (let pos = 0; pos < LINE_CAP; ) {
      const chunk = readAt(fd, LINE_CHUNK, pos);
      if (chunk.length === 0) break;
      acc += chunk.toString('utf8');
      const end = acc.indexOf('\n');
      if (end >= 0) return acc.slice(0, end);
      pos += chunk.length;
    }
    return acc;
  });
}

/** The content of the first block, at most 128 KB. */
function firstBlock(path: string): Buffer {
  const head = withFile(path, (fd) => readAt(fd, MAX_HEADER_BYTES + 3 + BLOCK_CAP, 0));
  const header = frameHeader(head);
  if (!header || head.length < header.length + 3) return Buffer.alloc(0);
  const packed = head.subarray(0, blockAt(head, header.length).end);
  return zstdDecompressSync(packed, { finishFlush: zlibConstants.ZSTD_e_continue });
}

// Of every rollout at once when one of them changes, so it must not decode more than it needs.
function compressedFirstLine(path: string): string {
  const start = firstBlock(path);
  const end = start.indexOf('\n');
  if (end >= 0) return start.toString('utf8', 0, end);
  const text = zstdDecompressSync(assertWhole(readFileSync(path)), unpackLimit).toString('utf8');
  return text.split('\n', 1)[0]!;
}

/** Null when the file could not be read. */
export function firstLine(path: string): string | null {
  try {
    return withStored(path, (stored, compressed) => (compressed ? compressedFirstLine(stored) : plainFirstLine(stored)));
  } catch {
    return null;
  }
}

/** Null when the file does not tell, as those of older Codex versions. */
function contentSize(compressedPath: string): number | null {
  try {
    return frameHeader(withFile(compressedPath, (fd) => readAt(fd, MAX_HEADER_BYTES, 0)))?.contentSize ?? null;
  } catch {
    return null;
  }
}

export function statRollout(
  path: string,
  unreadable?: ReportUnreadable,
): Pick<DiscoveredFile, 'mtimeMs' | 'size'> | null {
  for (const stored of placesOf(path)) {
    let denied = false;
    const st = statSource(stored, () => (denied = true));
    if (denied) {
      unreadable?.(path);
      return null;
    }
    if (st) return isCompressed(stored) ? { ...st, size: contentSize(stored) ?? st.size } : st;
  }
  return null;
}

/** The file that holds the rollout now, or the place that cannot be looked at. `path` when the rollout is gone. */
export function storedRollout(path: string): string {
  for (const stored of placesOf(path)) {
    try {
      if (statSync(stored, { throwIfNoEntry: false })) return stored;
    } catch {
      return stored;
    }
  }
  return path;
}

/** A copy in `sessions/` counts before one in the archive. */
export const isArchivedRollout = (path: string): boolean => dirname(storedRollout(path)) !== dirname(path);

/** Null when the rollout is not compressed, or gone. */
export function compressedRollout(path: string): CompressedFile | null {
  const stored = storedRollout(path);
  if (!isCompressed(stored)) return null;
  return {
    path: stored,
    size: contentSize(stored),
    read: async () => unpackAsync(assertWhole(await readFile(stored)), unpackLimit),
  };
}
