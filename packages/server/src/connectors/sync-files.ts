/**
 * Building blocks for the connectors' {@link SyncFiles} hooks: path
 * containment for companion files, and a conservative JSONL filter for shared
 * cross-project files. The filters are a privacy boundary — what they let
 * through leaves the machine — so anything they cannot positively attribute
 * to a selected session is dropped.
 */

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { SourceRoot, SyncFiles } from './types.js';

/**
 * `path` relative to `root`, as segments; null when it is not strictly inside
 * (outside, the root itself, or on another drive).
 */
export function segmentsUnder(root: string, path: string): string[] | null {
  const rel = relative(root, path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep);
}

/**
 * True when `candidate` exists, is a regular file, and its real path stays
 * inside `dir`'s real path — so neither `..` nor a planted symlink can pull a
 * file from elsewhere into an upload.
 */
export function isFileWithin(dir: string, candidate: string): boolean {
  let realDir: string;
  let real: string;
  try {
    realDir = realpathSync(dir);
    real = realpathSync(candidate);
    if (!statSync(real).isFile()) return false;
  } catch {
    return false;
  }
  return real.startsWith(realDir + sep);
}

/**
 * Keep the JSONL entries `keep` accepts, re-serialized from the parse so a
 * line carries no text beyond the entry it was judged on. Blank, unparseable,
 * and non-object lines are dropped.
 */
export function filterJsonlEntries(content: string, keep: (entry: Record<string, unknown>) => boolean): string {
  const out: string[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const entry = parsed as Record<string, unknown>;
    if (keep(entry)) out.push(JSON.stringify(entry));
  }
  return out.length > 0 ? `${out.join('\n')}\n` : '';
}

/** The shared-file half of {@link SyncFiles} for a connector that has none. */
export const NO_SHARED_FILES: Pick<SyncFiles, 'sharedFiles' | 'filterShared'> = {
  sharedFiles: () => [],
  filterShared: () => '',
};

/** `<root>/<name>` when it is an existing file inside the root, else nothing. */
export function sharedFileAt(root: SourceRoot, name: string): string[] {
  const path = join(root.path, name);
  return isFileWithin(root.path, path) ? [path] : [];
}
