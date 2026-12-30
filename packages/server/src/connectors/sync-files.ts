import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { SourceRoot, SyncFiles } from './types.js';

export function segmentsUnder(root: string, path: string): string[] | null {
  const rel = relative(root, path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep);
}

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

export const NO_SHARED_FILES: Pick<SyncFiles, 'sharedPaths' | 'sharedFiles' | 'filterShared'> = {
  sharedPaths: () => [],
  sharedFiles: () => [],
  filterShared: () => '',
};

export function sharedFileAt(root: SourceRoot, name: string): string[] {
  const path = join(root.path, name);
  return isFileWithin(root.path, path) ? [path] : [];
}
