import { isAbsolute, join, relative } from 'node:path';
import { rec } from './json.js';
import { readAgentDirs, type AgentDirSpec } from './agent-md.js';
import { isReadableRepoConfig, readJsonFile, readTomlFile, repoConfigsIn } from './extensions/config-files.js';
import { claudeStyleHooks, type HookSource } from './extensions/hooks.js';
import { mcpServersFrom, readMcpJsonFile } from './extensions/mcp.js';
import { readSkillDirs, resolveReal } from './skill-md.js';
import type { HookEntry, McpServerEntry, SkillEntry, SubagentEntry } from './types.js';

export function contains(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return !rel.startsWith('..') && !isAbsolute(rel);
}

// Good for one scan: committed links can form loops, so no directory is entered twice, nor one above the scan.
export function descendInside(projectDir: string, scanDir: string): (dir: string) => boolean {
  const root = resolveReal(projectDir);
  const start = resolveReal(scanDir);
  // The scanned directory can itself be a link to the project root: read it, but do not walk the repository.
  if (contains(start, root)) return () => false;
  const entered = new Set<string>();
  return (dir) => {
    const real = resolveReal(dir);
    if (entered.has(real) || !contains(root, real) || contains(real, start)) return false;
    entered.add(real);
    return true;
  };
}

// Many small plugins of a repository can link to one large folder: it is read for the first of them.
export function firstToRead(): (dir: string) => boolean {
  const read = new Set<string>();
  return (dir) => {
    const real = resolveReal(dir);
    return !read.has(real) && !!read.add(real);
  };
}

// Only the project root is read: no walk up to parents or down into subdirectories.
export function projectSkillsIn(
  projectDir: string,
  relDirs: readonly string[],
  opts: { recursive?: boolean } = {},
): SkillEntry[] {
  return readSkillDirs(
    relDirs
      .map((rel) => join(projectDir, rel))
      .map((dir) => ({ dir, origin: 'project' as const, ...opts, descendInto: descendInside(projectDir, dir) })),
  );
}

export function projectMcpJson(projectDir: string, relFiles: readonly string[]): McpServerEntry[] {
  return relFiles
    .map((rel) => join(projectDir, rel))
    .filter(isReadableRepoConfig)
    .flatMap((path) => readMcpJsonFile(path, { scope: 'project', project: projectDir }));
}

export function projectMcpKey(projectDir: string, relFiles: readonly string[], key: string): McpServerEntry[] {
  return projectMcpFrom(projectDir, relFiles, (config) => config[key]);
}

export function projectMcpFrom(
  projectDir: string,
  relFiles: readonly string[],
  serversIn: (config: Record<string, unknown>) => unknown,
): McpServerEntry[] {
  return relFiles.flatMap((rel) => {
    const path = join(projectDir, rel);
    if (!isReadableRepoConfig(path)) return [];
    const parsed = rec(rel.endsWith('.toml') ? readTomlFile(path) : readJsonFile(path));
    return mcpServersFrom(serversIn(parsed), { scope: 'project', project: projectDir, sourcePath: path });
  });
}

export function readRepoConfig(path: string): Record<string, unknown> {
  if (!isReadableRepoConfig(path)) return {};
  return rec(path.endsWith('.toml') ? readTomlFile(path) : readJsonFile(path));
}

// `settings.local.json` and the like: every agent that has one keeps it out of git.
export function isMachineLocal(path: string): boolean {
  return path.endsWith('.local.json');
}

export function projectAgentsIn(
  projectDir: string,
  relDirs: readonly string[],
  opts: Omit<AgentDirSpec, 'dir' | 'origin' | 'descendInto'> = {},
): SubagentEntry[] {
  return readAgentDirs(
    relDirs
      .map((rel) => join(projectDir, rel))
      .map((dir) => ({ ...opts, dir, origin: 'project' as const, descendInto: descendInside(projectDir, dir) })),
  );
}

type HooksParser = (hooksMap: unknown, src: HookSource) => HookEntry[];

function hooksInFile(path: string, parse: HooksParser): HookEntry[] {
  const hooks = parse(readRepoConfig(path).hooks, { scope: 'project', sourcePath: path });
  return isMachineLocal(path) ? hooks.map((h) => ({ ...h, uncommitted: true })) : hooks;
}

export function projectHooksIn(
  projectDir: string,
  relFiles: readonly string[],
  parse: HooksParser = claudeStyleHooks,
): HookEntry[] {
  return relFiles.flatMap((rel) => hooksInFile(join(projectDir, rel), parse));
}

export function projectHookDir(
  projectDir: string,
  relDir: string,
  parse: HooksParser = claudeStyleHooks,
): HookEntry[] {
  return repoConfigsIn(join(projectDir, relDir), '.json').flatMap((path) => hooksInFile(path, parse));
}
