import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { expandHome } from '../../config.js';
import { antigravityHome } from '../../settings.js';
import { isReadableRepoConfig } from '../extensions/config-files.js';
import { rec, str } from '../json.js';
import { contains, readRepoConfig } from '../project-extensions.js';
import { resolveReal } from '../skill-md.js';

type DirTest = (dir: string) => boolean;

interface PathEntry {
  path: string;
  includeOnly: string[];
  included: DirTest;
  excluded: DirTest;
}

export interface RegisteredDirs {
  dirs: string[];
  // A top-level `exclude` also applies to what the default folders hold.
  hides: DirTest;
}

// Without limits a repository could name one large folder thousands of times and block the server.
const MAX_ENTRIES = 500;
const MAX_PATTERNS = 500;
const MAX_MANIFESTS = 10;
const MAX_CANDIDATES = 2000;
const MAX_PATTERN_LENGTH = 1024;

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value.slice(0, MAX_ENTRIES) : []);

function strings(value: unknown): string[] {
  return listOf(value).filter((v): v is string => typeof v === 'string' && v !== '' && v.length <= MAX_PATTERN_LENGTH);
}

// A pattern without `/` is an exact directory name; one with `/` is a raw suffix of the directory's path.
function matcher(patterns: string[]): DirTest {
  const names = new Set(patterns.filter((p) => !p.includes('/')));
  const suffixes = patterns.filter((p) => p.includes('/'));
  return (dir) => {
    if (names.has(basename(dir))) return true;
    const path = dir.split(sep).join('/');
    return suffixes.some((suffix) => path.endsWith(suffix));
  };
}

function pathEntries(list: unknown, patternsIn: (value: unknown) => string[]): PathEntry[] {
  return listOf(list).flatMap((raw) => {
    const entry = rec(raw);
    const path = expandHome(str(entry.path));
    if (!path) return [];
    const includeOnly = patternsIn(entry.include_only);
    return [{ path, includeOnly, included: matcher(includeOnly), excluded: matcher(patternsIn(entry.exclude)) }];
  });
}

const passes = (dir: string, { includeOnly, included, excluded }: PathEntry): boolean =>
  (includeOnly.length === 0 || included(dir)) && !excluded(dir);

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
  return names.map((name) => join(path, name));
}

// Where a manifest's paths lead; undefined for a path that agy ignores.
interface PathRules {
  entry: (path: string) => string | undefined;
  inherited: (path: string) => string | undefined;
  // What tells two items apart; undefined for an item that agy does not load.
  identity: (dir: string) => string | undefined;
}

function readManifest(manifestPath: string, itemFiles: readonly string[], rules: PathRules): RegisteredDirs {
  const dirs = new Map<string, string>();
  const hidden: string[] = [];
  const seen = new Set<string>();
  let candidates = MAX_CANDIDATES;
  let patterns = MAX_PATTERNS;

  // All manifests of a scan share the limit, since a directory is tested against each one's patterns.
  const patternsIn = (value: unknown): string[] => {
    const taken = strings(value).slice(0, patterns);
    patterns -= taken.length;
    return taken;
  };

  const read = (path: string, accepts: DirTest): void => {
    const real = resolveReal(path);
    if (seen.has(real) || seen.size >= MAX_MANIFESTS) return;
    seen.add(real);
    const manifest = readRepoConfig(path);
    hidden.push(...patternsIn(manifest.exclude));
    for (const entry of pathEntries(manifest.entries, patternsIn)) {
      const target = candidates > 0 ? rules.entry(entry.path) : undefined;
      if (target === undefined) continue;
      const found = itemDirs(entry, target, itemFiles).slice(0, candidates);
      candidates -= Math.max(found.length, 1);
      for (const dir of found) {
        if (entry.excluded(dir) || !accepts(dir)) continue;
        const id = rules.identity(dir);
        if (id !== undefined && !dirs.has(id)) dirs.set(id, dir);
      }
    }
    for (const entry of pathEntries(manifest.inherits, patternsIn)) {
      const target = rules.inherited(entry.path);
      if (target !== undefined) read(target, (dir) => accepts(dir) && passes(dir, entry));
    }
  };
  read(manifestPath, () => true);

  const hides = matcher(hidden);
  return { dirs: [...dirs.values()].filter((dir) => !hides(dir)), hides };
}

export function registeredDirs(fileName: string, itemFiles: readonly string[]): RegisteredDirs {
  const config = join(antigravityHome(), 'config');
  return readManifest(join(config, fileName), itemFiles, {
    // agy resolves a relative entry of an inherited manifest from the config folder too.
    entry: (path) => resolve(config, path),
    inherited: (path) => (isAbsolute(path) ? path : undefined),
    identity: (dir) => dir,
  });
}

// A home directory kept in git is no boundary for a project without a repository of its own.
export function repositoryRoot(projectDir: string): string {
  const home = resolveReal(homedir());
  for (let dir = projectDir; !contains(resolveReal(dir), home); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) break;
  }
  return projectDir;
}

// Whoever wrote the repository wrote this manifest, so, as in agy, nothing it names may lie outside.
export function repoRegisteredDirs(
  projectDir: string,
  fileName: string,
  itemFiles: readonly string[],
): RegisteredDirs {
  const root = repositoryRoot(projectDir);
  const realRoot = resolveReal(root);
  // By real path, so that one directory linked under many names is read once.
  const inside = (path: string): string | undefined => {
    const real = resolveReal(path);
    return contains(realRoot, real) ? real : undefined;
  };
  const locate = (path: string): string | undefined => {
    // By its text first: a path elsewhere, such as a network mount that hangs, must not even be looked at.
    const found = [resolve(projectDir, path), resolve(root, path)]
      .filter((p) => contains(root, p) || contains(realRoot, p))
      .find((p) => existsSync(p));
    return found !== undefined && inside(found) !== undefined ? found : undefined;
  };
  const repo = readManifest(join(projectDir, '.agents', fileName), itemFiles, {
    entry: locate,
    inherited: locate,
    identity: inside,
  });
  const home = registeredDirs(fileName, itemFiles);
  const hides: DirTest = (dir) => repo.hides(dir) || home.hides(dir);
  return { dirs: repo.dirs.filter((dir) => !hides(dir)), hides };
}
