import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDESCOPE_HOME, STATE_FILE_MODE, ensureStateDir } from '../config.js';
import type { CanonicalRow } from './canonical.js';
import { rec, str } from './json.js';
import { hasScanTexts, textsOfCacheRow, withScanTexts } from './scan-texts.js';
import type { SecretScanSource } from './types.js';

const CACHE_ROOT = join(CLAUDESCOPE_HOME, 'cache');

export interface NdjsonCache {
  path(sourcePath: string): string;
  /**
   * Null rows mean that the source could not be read: it throws, so that the indexed rows stay. Rows that are not
   * `complete` lack the text of a file that could not be read, so the secret scan does not take them as ready.
   */
  write(sourcePath: string, rows: CanonicalRow[] | null, complete?: boolean): void;
  /** What the last `write` for the source recorded. It outlives a restart, unlike what a connector remembers. */
  lastPrepared(sourcePath: string): { sessionId: string; cwd: string; title: string } | null;
  /** The session that the last `write` for the source recorded as the origin of copied rows, or ''. */
  lastForkedFrom(sourcePath: string): string;
  secretScan: SecretScanSource;
}

const WRITE_CHARS = 4 << 20;

// In parts, as the rows of a large transcript together can exceed Node's longest string. Renamed when complete:
// the secret scan trusts a file that starts with its revision. The sweep deletes one that a crash left.
function writeRows(path: string, rows: CanonicalRow[], complete: boolean): void {
  const unfinished = path.replace(/\.ndjson$/, '.part.ndjson');
  const fd = openSync(unfinished, 'w', STATE_FILE_MODE);
  try {
    let part = '';
    for (const row of rows) {
      part += `${JSON.stringify(complete ? withScanTexts(row) : row)}\n`;
      if (part.length < WRITE_CHARS) continue;
      writeFileSync(fd, part);
      part = '';
    }
    writeFileSync(fd, part || '\n');
  } finally {
    closeSync(fd);
  }
  renameSync(unfinished, path);
}

type CachedRow = Record<string, unknown>;

/** Reads no further than the row that it returns. */
function findRow(path: string, matches: (row: CachedRow) => boolean): CachedRow | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    let line: Buffer[] = [];
    for (;;) {
      const buf = Buffer.alloc(1 << 16);
      const chunk = buf.subarray(0, readSync(fd, buf, 0, buf.length, null));
      if (chunk.length === 0) return null;
      let from = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, from)) {
        const text = Buffer.concat([...line, chunk.subarray(from, end)]).toString('utf8');
        line = [];
        from = end + 1;
        const row = text ? rec(JSON.parse(text)) : {};
        if (matches(row)) return row;
      }
      line.push(chunk.subarray(from));
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function cacheFileName(sourcePath: string): string {
  return `${createHash('sha256').update(sourcePath).digest('hex').slice(0, 16)}.ndjson`;
}

// Failed discovery cannot establish that the source was deleted.
export function pruneNdjsonCaches(live: Map<string, Iterable<string>>): number {
  let removed = 0;
  for (const [agentId, sourcePaths] of live) {
    const dir = join(CACHE_ROOT, agentId);
    let entries: string[];
    try {
      entries = readdirSync(dir).filter((entry) => entry.endsWith('.ndjson'));
    } catch {
      continue;
    }
    if (entries.length === 0) continue;
    const keep = new Set<string>();
    for (const p of sourcePaths) keep.add(cacheFileName(p));
    for (const entry of entries) {
      if (keep.has(entry)) continue;
      try {
        rmSync(join(dir, entry), { force: true });
        removed += 1;
      } catch {}
    }
  }
  return removed;
}

// The fixed name is no source's, so the sweep deletes a file that a crash left.
export function writeAddedLines(agentId: string, lines: Buffer): string {
  const dir = join(CACHE_ROOT, agentId);
  ensureStateDir(CACHE_ROOT);
  ensureStateDir(dir);
  const path = join(dir, 'added-lines.ndjson');
  writeFileSync(path, lines, { mode: STATE_FILE_MODE });
  return path;
}

export function ndjsonCache(agentId: string): NdjsonCache {
  const dir = join(CACHE_ROOT, agentId);
  const path = (sourcePath: string): string => join(dir, cacheFileName(sourcePath));
  return {
    path,
    write(sourcePath: string, rows: CanonicalRow[] | null, complete = true): void {
      if (!rows) throw new Error('the transcript could not be read');
      ensureStateDir(CACHE_ROOT);
      ensureStateDir(dir);
      writeRows(path(sourcePath), rows, complete);
    },
    lastPrepared(sourcePath) {
      const row = findRow(path(sourcePath), (r) => str(r.session_id) !== '');
      return row && { sessionId: str(row.session_id), cwd: str(row.cwd), title: str(row.title) };
    },
    lastForkedFrom(sourcePath) {
      return str(findRow(path(sourcePath), (r) => str(r.forked_from_session_id) !== '')?.forked_from_session_id);
    },
    secretScan: {
      linesPath: path,
      isReady: (sourcePath) => hasScanTexts(path(sourcePath)),
      textsOf: textsOfCacheRow,
    },
  };
}
