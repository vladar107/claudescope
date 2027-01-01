import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { rec, str } from '../json.js';
import { isAbsent } from '../source-files.js';

const INDEX_FILE = 'session_index.jsonl';

export const sessionIndexPath = (sessionsDir: string): string => join(dirname(sessionsDir), INDEX_FILE);

/** Where a mirror has it, because sync writes nothing outside of a root. */
export const syncedIndexPath = (sessionsDir: string): string => join(sessionsDir, INDEX_FILE);

/** By session. Null when the file is there but cannot be read. */
export type SessionNames = ReadonlyMap<string, string> | null;

/** Codex adds a line for each change, so the last name of a session counts. */
function parseNames(text: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const line of text.split('\n')) {
    try {
      const entry = rec(JSON.parse(line));
      const name = str(entry.thread_name).trim();
      if (str(entry.id) && name) names.set(str(entry.id), name);
    } catch {}
  }
  return names;
}

const known = new Map<string, { version: string; names: ReadonlyMap<string, string> }>();

export function readSessionNames(sessionsDir: string): SessionNames {
  for (const path of [sessionIndexPath(sessionsDir), syncedIndexPath(sessionsDir)]) {
    try {
      const { ino, size, mtimeMs } = statSync(path);
      const version = `${ino}:${size}:${mtimeMs}`;
      const last = known.get(path);
      if (last?.version === version) return last.names;
      const names = parseNames(readFileSync(path, 'utf8'));
      known.set(path, { version, names });
      return names;
    } catch (err) {
      if (!isAbsent(err)) return null;
    }
  }
  return new Map();
}
