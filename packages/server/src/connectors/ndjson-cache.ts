import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDESCOPE_HOME, STATE_FILE_MODE, ensureStateDir } from '../config.js';
import type { CanonicalRow } from './canonical.js';
import { hasScanTexts, textsOfCacheRow, withScanTexts } from './scan-texts.js';
import type { SecretScanSource } from './types.js';

const CACHE_ROOT = join(CLAUDESCOPE_HOME, 'cache');

export interface NdjsonCache {
  path(sourcePath: string): string;
  /** Null rows mean that the source could not be read: it throws, so that the indexed rows stay. */
  write(sourcePath: string, rows: CanonicalRow[] | null): void;
  secretScan: SecretScanSource;
}

const WRITE_CHARS = 4 << 20;

// In parts, as the rows of a large transcript together can exceed Node's longest string. Renamed when complete:
// the secret scan trusts a file that is there. The sweep deletes one that a crash left.
function writeRows(path: string, rows: CanonicalRow[]): void {
  const unfinished = path.replace(/\.ndjson$/, '.part.ndjson');
  const fd = openSync(unfinished, 'w', STATE_FILE_MODE);
  try {
    let part = '';
    for (const row of rows) {
      part += `${JSON.stringify(withScanTexts(row))}\n`;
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
    write(sourcePath: string, rows: CanonicalRow[] | null): void {
      if (!rows) throw new Error('the transcript could not be read');
      ensureStateDir(CACHE_ROOT);
      ensureStateDir(dir);
      writeRows(path(sourcePath), rows);
    },
    secretScan: {
      linesPath: path,
      isReady: (sourcePath) => hasScanTexts(path(sourcePath)),
      textsOf: textsOfCacheRow,
    },
  };
}
