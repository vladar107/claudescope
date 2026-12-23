import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { isReadableRepoConfig } from './extensions/config-files.js';
import { readSkillDirs, readSkillFile, SKILL_FILE, type SkillDirSpec } from './skill-md.js';
import type { SkillEntry } from './types.js';

const MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];

export interface Manifest {
  skills?: unknown;
  commands?: unknown;
  agents?: unknown;
}

export function manifestPaths(root: string, value: unknown): string[] {
  const raw = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== 'string' || v === '' || isAbsolute(v)) continue;
    const abs = resolve(root, v);
    const rel = relative(root, abs);
    if (rel.startsWith('..')) continue;
    out.push(abs);
  }
  return out;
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

  const skillDirs = new Set([join(root, 'skills')]);
  for (const m of manifests) for (const d of manifestPaths(root, m.skills)) skillDirs.add(d);

  const declaredCommands = manifests.flatMap((m) => manifestPaths(root, m.commands));
  const commandDirs = declaredCommands.length > 0 ? declaredCommands : [join(root, 'commands')];

  const specs: SkillDirSpec[] = [
    ...[...skillDirs].map((dir) => ({ ...base, dir })),
    ...commandDirs.map((dir) => ({ ...base, dir, rootFiles: true, anyRootFile: true })),
  ];
  const entries = readSkillDirs(specs);
  if (entries.length > 0) return entries;

  const single = readSkillFile(join(root, SKILL_FILE), plugin.name, base);
  return single ? [single] : [];
}
