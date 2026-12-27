import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { isReadableRepoConfig } from './extensions/config-files.js';
import { readSkillDirs, readSkillFile, resolveReal, SKILL_FILE, type SkillDirSpec } from './skill-md.js';
import type { SkillEntry } from './types.js';

const MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];

export interface Manifest {
  skills?: unknown;
  commands?: unknown;
  agents?: unknown;
}

const MAX_MANIFEST_PATHS = 500;

// Through a committed link a manifest can name one folder in endless ways.
export function distinctPaths(paths: string[]): string[] {
  const byReal = new Map<string, string>();
  for (const path of paths) {
    const real = resolveReal(path);
    if (!byReal.has(real)) byReal.set(real, path);
  }
  return [...byReal.values()];
}

export function manifestPaths(root: string, value: unknown): string[] {
  const raw = typeof value === 'string' ? [value] : Array.isArray(value) ? value.slice(0, MAX_MANIFEST_PATHS) : [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== 'string' || v === '' || isAbsolute(v)) continue;
    const abs = resolve(root, v);
    const rel = relative(root, abs);
    if (rel.startsWith('..')) continue;
    out.push(abs);
  }
  return distinctPaths(out);
}

export function readManifests(root: string): Manifest[] {
  const out: Manifest[] = [];
  for (const name of MANIFESTS) {
    const path = join(root, name);
    if (!isReadableRepoConfig(path)) continue;
    try {
      const m = JSON.parse(readFileSync(path, 'utf8')) as Manifest | null;
      if (m && typeof m === 'object') out.push(m);
    } catch {}
  }
  return out;
}

export function readPluginSkills(root: string, plugin: SkillPlugin, namePrefix?: string): SkillEntry[] {
  const manifests = readManifests(root);
  const base = { origin: 'plugin' as const, plugin, ...(namePrefix ? { namePrefix } : {}) };

  const skillDirs = distinctPaths([join(root, 'skills'), ...manifests.flatMap((m) => manifestPaths(root, m.skills))]);

  const declaredCommands = distinctPaths(manifests.flatMap((m) => manifestPaths(root, m.commands)));
  const commandDirs = declaredCommands.length > 0 ? declaredCommands : [join(root, 'commands')];

  const specs: SkillDirSpec[] = [
    ...skillDirs.map((dir) => ({ ...base, dir })),
    ...commandDirs.map((dir) => ({ ...base, dir, rootFiles: true, anyRootFile: true })),
  ];
  const entries = readSkillDirs(specs);
  if (entries.length > 0) return entries;

  const single = readSkillFile(join(root, SKILL_FILE), plugin.name, base);
  return single ? [single] : [];
}
