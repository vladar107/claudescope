import { existsSync } from 'node:fs';
import { basename, isAbsolute, join, normalize, resolve } from 'node:path';
import { readAgentDirs, type AgentDirSpec } from '../agent-md.js';
import { isReadableRepoConfig, readJsonFile } from '../extensions/config-files.js';
import { claudeStyleHooks, readClaudeStyleHooksFile } from '../extensions/hooks.js';
import { mcpServersFrom } from '../extensions/mcp.js';
import { rec, str } from '../json.js';
import { contains, descendInside, firstToRead } from '../project-extensions.js';
import { readSkillDirs, readSkillFile, SKILL_FILE } from '../skill-md.js';
import type { HookEntry, McpServerEntry, PluginEntry, SkillEntry, SubagentEntry } from '../types.js';
import { realpathOrNull, type GrokPlugin } from './plugins.js';

const isInside = (realRoot: string | null, path: string): boolean => {
  const real = realpathOrNull(path);
  return realRoot !== null && real !== null && contains(realRoot, real);
};

// One manifest can hold hundreds of thousands of paths.
const MAX_DECLARED = 500;

// What the manifest names replaces the default folder. By text only: the caller limits how many are looked at.
function dirsOf({ root, manifest }: GrokPlugin, kind: 'skills' | 'commands' | 'agents'): string[] {
  const declared = manifest[kind] ?? kind;
  return (Array.isArray(declared) ? declared.slice(0, MAX_DECLARED) : [declared])
    .filter((path): path is string => typeof path === 'string' && path !== '' && !isAbsolute(path))
    .map((path) => resolve(root, path))
    .filter((path) => contains(root, path));
}

type SkillReader = (plugin: GrokPlugin) => SkillEntry[];

// Enough for any real repository; without a limit one could keep the server busy with a large tree of folders.
const MAX_REPO_PATHS = 2000;

export function grokSkillReader(maxPaths = Infinity): SkillReader {
  let left = maxPaths;
  const seenIn = { skills: new Set<string>(), commands: new Set<string>() };
  return (p) => {
    const { root, plugin } = p;
    const realRoot = realpathOrNull(root);
    if (realRoot === null) return [];
    // Grok loads no skill that a link brings in from outside the plugin. Inside, links can name one folder in endless ways.
    const insideOnce = (seen: Set<string>) => (path: string): boolean => {
      if (left <= 0) return false;
      left--;
      const real = realpathOrNull(path);
      return real !== null && contains(realRoot, real) && !seen.has(real) && !!seen.add(real);
    };
    const namePrefix = `${plugin.name}:`;
    const base = { origin: 'plugin' as const, plugin, namePrefix };

    const inSkills = insideOnce(seenIn.skills);
    const skills = dirsOf(p, 'skills').filter(inSkills).flatMap((dir) => {
      const file = join(dir, SKILL_FILE);
      const own = existsSync(file) && inSkills(file) ? readSkillFile(file, basename(dir), base) : null;
      const spec = { ...base, dir, accepts: inSkills, recursive: true, maxDepth: 5, descendInto: descendInside(root, dir) };
      return [...(own ? [own] : []), ...readSkillDirs([spec])];
    });
    const inCommands = insideOnce(seenIn.commands);
    // A folder there is no command, whatever it holds.
    const isCommand = (path: string): boolean => path.endsWith('.md') && inCommands(path);
    const commands = readSkillDirs(
      dirsOf(p, 'commands')
        .filter(inCommands)
        .map((dir) => ({ ...base, dir, accepts: isCommand, rootFiles: true, anyRootFile: true })),
    );
    const names = new Set<string>();
    return [
      // Grok calls a skill by its folder, whatever its frontmatter says, but a command by its frontmatter.
      ...skills.map((s) => ({ ...s, name: `${namePrefix}${s.dirName}` })),
      ...commands.map((s) => ({ ...s, dirName: s.name.slice(namePrefix.length) })),
    ].filter((s) => !names.has(s.name) && names.add(s.name));
  };
}

export const grokRepoSkillReader = (): SkillReader => grokSkillReader(MAX_REPO_PATHS);

const agentDirs = (p: GrokPlugin): AgentDirSpec[] =>
  dirsOf(p, 'agents').map((dir) => ({
    dir,
    origin: 'plugin',
    plugin: p.plugin,
    namePrefix: `${p.plugin.name}:`,
    // Grok skips a definition without both.
    include: (fm) => fm.name !== undefined && fm.description !== undefined,
  }));

export function grokPluginSubagents(plugins: GrokPlugin[]): SubagentEntry[] {
  return readAgentDirs(plugins.flatMap(agentDirs));
}

export function grokRepoPluginSubagents(plugins: GrokPlugin[]): SubagentEntry[] {
  const unread = firstToRead();
  return readAgentDirs(plugins.flatMap(agentDirs).slice(0, MAX_REPO_PATHS).filter(({ dir }) => unread(dir)));
}

// The file the manifest names, else the default one, if Grok would read it.
function fileOf(root: string, declared: unknown, fallback: string): string | undefined {
  const named = typeof declared === 'string' ? declared : fallback;
  const path = resolve(root, named);
  // By its text first, so that a path elsewhere, such as a network mount that hangs, is not even looked at.
  if (normalize(named).startsWith('..') || !contains(root, path) || !isInside(realpathOrNull(root), path)) return undefined;
  return isReadableRepoConfig(path) ? path : undefined;
}

const offIn = ({ enabled }: GrokPlugin): { enabled?: false } => (enabled ? {} : { enabled: false });

export function grokPluginMcpServers(p: GrokPlugin): McpServerEntry[] {
  const { root, plugin, manifest, manifestPath } = p;
  const src = { scope: 'plugin' as const, plugin };
  const file = fileOf(root, manifest.mcpServers, '.mcp.json');
  // Unlike Claude Code, Grok ignores a file without the `mcpServers` key.
  const fromFile = file ? mcpServersFrom(rec(readJsonFile(file)).mcpServers, { ...src, sourcePath: file }) : [];
  const inline = rec(manifest.mcpServers);
  const names = new Set(fromFile.map((s) => s.name));
  const declared = mcpServersFrom('mcpServers' in inline ? inline.mcpServers : inline, { ...src, sourcePath: manifestPath });
  return [...fromFile, ...declared.filter((s) => !names.has(s.name))].map((s) => ({ ...s, ...offIn(p) }));
}

export function grokPluginHooks(p: GrokPlugin): HookEntry[] {
  const { root, plugin, manifest, manifestPath } = p;
  const src = { scope: 'plugin' as const, plugin };
  const read = (): HookEntry[] => {
    if (manifest.hooks && typeof manifest.hooks === 'object') {
      const inline = rec(manifest.hooks);
      return claudeStyleHooks('hooks' in inline ? inline.hooks : inline, { ...src, sourcePath: manifestPath });
    }
    const file = fileOf(root, manifest.hooks, join('hooks', 'hooks.json'));
    return file ? readClaudeStyleHooksFile(file, src) : [];
  };
  return read().map((h) => ({ ...h, ...offIn(p) }));
}

export function grokPluginRow(p: GrokPlugin, readSkills: SkillReader): PluginEntry {
  const { root, plugin, manifest, projectOnly } = p;
  const description = str(manifest.description);
  return {
    name: plugin.name,
    ...(plugin.marketplace ? { marketplace: plugin.marketplace } : {}),
    ...(plugin.version ? { version: plugin.version } : {}),
    ...(description ? { description } : {}),
    kind: 'bundle',
    ...(projectOnly ? { scope: 'project' as const } : {}),
    ...offIn(p),
    contents: {
      skills: readSkills(p).length,
      mcpServers: grokPluginMcpServers(p).length,
      hooks: grokPluginHooks(p).length,
    },
    sourcePath: root,
  };
}
