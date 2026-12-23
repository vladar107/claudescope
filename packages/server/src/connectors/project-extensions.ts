import { isAbsolute, join, relative } from 'node:path';
import { rec } from './json.js';
import { isReadableRepoConfig, readJsonFile, readTomlFile } from './extensions/config-files.js';
import { mcpServersFrom, readMcpJsonFile } from './extensions/mcp.js';
import { readSkillDirs, resolveReal } from './skill-md.js';
import type { McpServerEntry, SkillEntry } from './types.js';

// Only the project root is read: no walk up to parents or down into subdirectories.
export function projectSkillsIn(
  projectDir: string,
  relDirs: readonly string[],
  opts: { recursive?: boolean } = {},
): SkillEntry[] {
  const root = resolveReal(projectDir);
  const inside = (dir: string): boolean => {
    const rel = relative(root, resolveReal(dir));
    return !rel.startsWith('..') && !isAbsolute(rel);
  };
  return readSkillDirs(
    relDirs.map((rel) => ({
      dir: join(projectDir, rel),
      origin: 'project' as const,
      ...opts,
      descendInto: inside,
    })),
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
