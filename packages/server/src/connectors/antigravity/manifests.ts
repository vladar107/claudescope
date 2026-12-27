import { readdirSync } from 'node:fs';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { expandHome } from '../../config.js';
import { antigravityHome } from '../../settings.js';
import { isReadableRepoConfig } from '../extensions/config-files.js';
import { rec, str } from '../json.js';
import { readRepoConfig } from '../project-extensions.js';
import { resolveReal } from '../skill-md.js';

interface PathEntry {
  path: string;
  includeOnly: string[];
  exclude: string[];
}

export interface RegisteredDirs {
  dirs: string[];
  // A top-level `exclude` also applies to what the default folders hold.
  hides: (dir: string) => boolean;
}

function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).filter((v): v is string => typeof v === 'string' && v !== '');
}

function pathEntries(list: unknown): PathEntry[] {
  return (Array.isArray(list) ? list : []).flatMap((raw) => {
    const entry = rec(raw);
    const path = expandHome(str(entry.path));
    return path ? [{ path, includeOnly: strings(entry.include_only), exclude: strings(entry.exclude) }] : [];
  });
}

// A pattern without `/` is an exact directory name; one with `/` is a raw suffix of the directory's path.
function matches(dir: string, patterns: string[]): boolean {
  const path = dir.split(sep).join('/');
  return patterns.some((p) => (p.includes('/') ? path.endsWith(p) : basename(dir) === p));
}

const passes = (dir: string, { includeOnly, exclude }: PathEntry): boolean =>
  (includeOnly.length === 0 || matches(dir, includeOnly)) && !matches(dir, exclude);

function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

// An entry is one item, or a folder scanned one level deep where `include_only` can also name a deeper item.
function itemDirs(entry: PathEntry, path: string, itemFiles: readonly string[]): string[] {
  const named = itemFiles.find((f) => path.endsWith(join(sep, f)));
  const item = named ? path.slice(0, -named.length - 1) : path;
  if (itemFiles.some((f) => isReadableRepoConfig(join(item, f)))) return passes(item, entry) ? [item] : [];
  const names =
    entry.includeOnly.length > 0
      ? entry.includeOnly.filter((p) => !p.startsWith('/') && !p.split('/').includes('..'))
      : namesIn(path);
  return names.map((name) => join(path, name)).filter((dir) => !matches(dir, entry.exclude));
}

export function registeredDirs(fileName: string, itemFiles: readonly string[]): RegisteredDirs {
  const config = join(antigravityHome(), 'config');
  const dirs = new Set<string>();
  const hidden: string[] = [];
  const seen = new Set<string>();

  const read = (path: string, accepts: (dir: string) => boolean): void => {
    const real = resolveReal(path);
    if (seen.has(real)) return;
    seen.add(real);
    const manifest = readRepoConfig(path);
    hidden.push(...strings(manifest.exclude));
    for (const entry of pathEntries(manifest.entries)) {
      // agy resolves a relative entry of an inherited manifest from the config folder too.
      for (const dir of itemDirs(entry, resolve(config, entry.path), itemFiles)) if (accepts(dir)) dirs.add(dir);
    }
    for (const entry of pathEntries(manifest.inherits)) {
      if (isAbsolute(entry.path)) read(entry.path, (dir) => accepts(dir) && passes(dir, entry));
    }
  };
  read(join(config, fileName), () => true);

  const hides = (dir: string): boolean => matches(dir, hidden);
  return { dirs: [...dirs].filter((dir) => !hides(dir)), hides };
}
