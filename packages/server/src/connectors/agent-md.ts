import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SkillOrigin, SkillPlugin } from '@claudescope/shared';
import { isReadableRepoConfig } from './extensions/config-files.js';
import { isoMtime, parseFrontmatterFields, resolveReal } from './skill-md.js';
import type { SubagentEntry } from './types.js';

const FRONTMATTER_KEYS = ['name', 'description', 'model', 'mode', 'disable', 'subagent'] as const;

export type AgentFrontmatter = Partial<Record<(typeof FRONTMATTER_KEYS)[number], string>>;

export interface AgentDirSpec {
  dir: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  namePrefix?: string;
  recursive?: boolean;
  maxDepth?: number;
  descendInto?: (dir: string) => boolean;
  namespaceSubdirs?: boolean;
  suffixes?: string[];
  dirFile?: string;
  nameFromFile?: boolean;
  include?: (fm: AgentFrontmatter, id: string) => boolean;
}

export function parseAgentFrontmatter(raw: string): AgentFrontmatter {
  return parseFrontmatterFields(raw, FRONTMATTER_KEYS);
}

function entryFor(file: string, id: string, segments: string[], spec: Omit<AgentDirSpec, 'dir'>): SubagentEntry | null {
  if (!isReadableRepoConfig(file)) return null;
  let fm: AgentFrontmatter;
  let updatedAt: string;
  try {
    fm = parseAgentFrontmatter(readFileSync(file, 'utf8'));
    updatedAt = isoMtime(file);
  } catch {
    return null;
  }
  if (spec.include && !spec.include(fm, id)) return null;

  const prefix = spec.namePrefix ?? '';
  const ns = spec.namespaceSubdirs ? segments.map((s) => `${s}:`).join('') : '';
  const base = spec.nameFromFile ? id : (fm.name ?? id);
  const other = spec.nameFromFile ? fm.name : id;
  const name = `${prefix}${ns}${base}`;
  const candidates = [other ? `${prefix}${ns}${other}` : '', prefix ? `${ns}${base}` : ''];
  const aliases = [...new Set(candidates)].filter((a) => a !== '' && a !== name);

  return {
    name,
    aliases,
    ...(fm.description ? { description: fm.description } : {}),
    ...(fm.model ? { model: fm.model } : {}),
    origin: spec.origin,
    ...(spec.plugin ? { plugin: spec.plugin } : {}),
    path: file,
    realPath: resolveReal(file),
    updatedAt,
  };
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function idOf(fileName: string, suffixes: string[]): { id: string; rank: number } | null {
  for (let rank = 0; rank < suffixes.length; rank++) {
    const suffix = suffixes[rank] as string;
    if (fileName.length > suffix.length && fileName.endsWith(suffix)) {
      return { id: fileName.slice(0, -suffix.length), rank };
    }
  }
  return null;
}

function walk(dir: string, segments: string[], spec: AgentDirSpec, out: SubagentEntry[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const suffixes = spec.suffixes ?? ['.md'];
  const files = new Map<string, { file: string; rank: number }>();
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const path = join(dir, name);
    if (isDir(path)) {
      const nested = spec.dirFile ? join(path, spec.dirFile) : '';
      if (nested && isFile(nested)) {
        const entry = entryFor(nested, name, segments, spec);
        if (entry) out.push(entry);
      } else if (spec.recursive && segments.length < (spec.maxDepth ?? 4) && (spec.descendInto?.(path) ?? true)) {
        walk(path, [...segments, name], spec, out);
      }
      continue;
    }
    const match = idOf(name, suffixes);
    if (!match) continue;
    const seen = files.get(match.id);
    if (!seen || match.rank < seen.rank) files.set(match.id, { file: path, rank: match.rank });
  }
  for (const [id, { file }] of files) {
    const entry = entryFor(file, id, segments, spec);
    if (entry) out.push(entry);
  }
}

export function readAgentDir(spec: AgentDirSpec): SubagentEntry[] {
  const out: SubagentEntry[] = [];
  walk(spec.dir, [], spec, out);
  return out;
}

export function readAgentDirs(specs: AgentDirSpec[]): SubagentEntry[] {
  return specs.flatMap((spec) => readAgentDir(spec));
}

export function readAgentFile(file: string, spec: Omit<AgentDirSpec, 'dir'>): SubagentEntry | null {
  if (!isFile(file)) return null;
  const match = idOf(basename(file), spec.suffixes ?? ['.md']);
  return match ? entryFor(file, match.id, [], spec) : null;
}
