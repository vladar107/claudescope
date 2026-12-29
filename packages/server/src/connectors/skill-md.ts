import { readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { SkillOrigin, SkillPlugin } from '@claudescope/shared';
import { isReadableRepoConfig, readHead } from './extensions/config-files.js';
import type { SkillEntry } from './types.js';

export const SKILL_FILE = 'SKILL.md';

export interface SkillDirSpec {
  dir: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  namePrefix?: string;
  recursive?: boolean;
  maxDepth?: number;
  rootFiles?: boolean;
  anyRootFile?: boolean;
  // Limits recursion only: a direct skill dir may still link anywhere.
  descendInto?: (dir: string) => boolean;
  // Tested before anything at the path is read.
  accepts?: (path: string) => boolean;
}

export interface SkillFrontmatter {
  name?: string;
  description?: string;
}

export function parseFrontmatterFields<K extends string>(raw: string, keys: readonly K[]): Partial<Record<K, string>> {
  const lines = raw.split('\n');
  if (lines[0]?.trim() !== '---') return {};
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return {};

  const fm: Partial<Record<K, string>> = {};
  for (let i = 1; i < end; i++) {
    const m = (lines[i] ?? '').match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1] as K;
    if (!keys.includes(key)) continue;
    let value = (m[2] as string).trim();
    if (value === '' || /^[>|][+-]?$/.test(value)) {
      const parts: string[] = [];
      while (i + 1 < end && /^\s+\S/.test(lines[i + 1] ?? '')) {
        parts.push((lines[++i] as string).trim());
      }
      value = parts.join(' ');
    }
    value = value.replace(/^(["'])(.*)\1$/, '$2').trim();
    if (value) fm[key] = value;
  }
  return fm;
}

export function parseSkillFrontmatter(raw: string): SkillFrontmatter {
  return parseFrontmatterFields(raw, ['name', 'description']);
}

export function isoMtime(path: string): string {
  return new Date(statSync(path).mtimeMs).toISOString();
}

export function resolveReal(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function entryFor(
  skillPath: string,
  file: string,
  fallbackName: string,
  spec: SkillDirSpec,
): SkillEntry | null {
  try {
    const fm = parseSkillFrontmatter(readHead(file));
    return {
      name: `${spec.namePrefix ?? ''}${fm.name ?? fallbackName}`,
      dirName: fallbackName,
      ...(fm.description ? { description: fm.description } : {}),
      origin: spec.origin,
      ...(spec.plugin ? { plugin: spec.plugin } : {}),
      path: skillPath,
      realPath: resolveReal(skillPath),
      updatedAt: isoMtime(file),
    };
  } catch {
    return null;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function walk(dir: string, spec: SkillDirSpec, depth: number, out: SkillEntry[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const path = join(dir, name);
    if (spec.accepts && !spec.accepts(path)) continue;
    if (isDir(path)) {
      const skillFile = join(path, SKILL_FILE);
      if (statOk(skillFile) && (spec.accepts?.(skillFile) ?? true)) {
        const entry = entryFor(path, skillFile, name, spec);
        if (entry) out.push(entry);
      } else if (spec.recursive && depth < (spec.maxDepth ?? 4) && (spec.descendInto?.(path) ?? true)) {
        walk(path, spec, depth + 1, out);
      }
    } else if (spec.rootFiles && depth === 0 && name.endsWith('.md') && isReadableRepoConfig(path)) {
      const entry = entryFor(path, path, basename(name, '.md'), spec);
      if (entry && (entry.description || spec.anyRootFile)) out.push(entry);
    }
  }
}

function statOk(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function readSkillsDir(spec: SkillDirSpec): SkillEntry[] {
  const out: SkillEntry[] = [];
  walk(spec.dir, spec, 0, out);
  return out;
}

export function readSkillFile(file: string, fallbackName: string, spec: Omit<SkillDirSpec, 'dir'>): SkillEntry | null {
  if (!isReadableRepoConfig(file)) return null;
  return entryFor(dirname(file), file, fallbackName, { ...spec, dir: dirname(file) });
}

export function readSkillDirs(specs: SkillDirSpec[]): SkillEntry[] {
  return specs.flatMap((spec) => readSkillsDir(spec));
}
