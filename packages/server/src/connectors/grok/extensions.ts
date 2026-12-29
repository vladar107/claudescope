import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { grokHome } from '../../settings.js';
import { rec } from '../json.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { filesIn, readJsonFile, readTomlFile } from '../extensions/config-files.js';
import { readClaudeStyleHooksFile } from '../extensions/hooks.js';
import { mcpServersFrom } from '../extensions/mcp.js';
import { projectPluginToggles, type PluginToggle } from '../extensions/plugin-toggles.js';
import { projectHookDir, projectHooksIn, projectMcpJson, projectMcpKey } from '../project-extensions.js';
import { grokPluginHooks, grokPluginMcpServers, grokPluginRow, grokRepoSkillReader, grokSkillReader } from './plugin-contents.js';
import { grokHomePlugins, grokRepoPlugins, realpathOrNull, type GrokPlugin } from './plugins.js';

function scansMcpsOf(vendor: string): boolean {
  const compat = rec(rec(readTomlFile(join(grokHome(), 'config.toml'))).compat);
  return rec(compat[vendor]).mcps !== false;
}

// Grok looks beside its own home, not in CLAUDE_CONFIG_DIR. `.claude.json` also holds OAuth data: take only this one key.
function compatServers(vendor: string, file: string): McpServerEntry[] {
  // Without this, another agent's servers alone would make Grok look installed.
  if (!existsSync(grokHome()) || !scansMcpsOf(vendor)) return [];
  const path = join(dirname(grokHome()), file);
  return mcpServersFrom(rec(readJsonFile(path)).mcpServers, { scope: 'user', sourcePath: path });
}

export function grokMcpServers(): McpServerEntry[] {
  const path = join(grokHome(), 'config.toml');
  const config = rec(readTomlFile(path));
  const user = mcpServersFrom(config.mcp_servers, { scope: 'user', sourcePath: path });
  const names = new Set(user.map((s) => s.name));
  const compat = [...compatServers('claude', '.claude.json'), ...compatServers('cursor', '.cursor/mcp.json')].filter(
    (s) => !names.has(s.name) && names.add(s.name),
  );
  // `grok mcp disable` can only record a server defined in another file here.
  const off = new Set(Array.isArray(config.disabled_mcp_servers) ? config.disabled_mcp_servers : []);
  return [...user, ...compat, ...grokHomePlugins().flatMap(grokPluginMcpServers)].map((s) =>
    off.has(s.name) ? { ...s, enabled: false } : s,
  );
}

export function grokProjectMcpServers(projectDir: string): McpServerEntry[] {
  // With the home directory indexed as a project, this file is the one `grokMcpServers` reads.
  const homeCursor = realpathOrNull(join(dirname(grokHome()), '.cursor', 'mcp.json'));
  const readsCursor =
    scansMcpsOf('cursor') &&
    (homeCursor === null || realpathOrNull(join(projectDir, '.cursor', 'mcp.json')) !== homeCursor);
  return [
    ...projectMcpKey(projectDir, ['.grok/config.toml'], 'mcp_servers'),
    ...(scansMcpsOf('claude') ? projectMcpJson(projectDir, ['.mcp.json']) : []),
    ...(readsCursor ? projectMcpJson(projectDir, ['.cursor/mcp.json']) : []),
    ...grokRepoPlugins(projectDir).flatMap(grokPluginMcpServers),
  ];
}

export function grokHookEntries(): HookEntry[] {
  const user = filesIn(join(grokHome(), 'hooks'), '.json').flatMap((f) =>
    readClaudeStyleHooksFile(f, { scope: 'user' }),
  );
  return [...user, ...grokHomePlugins().flatMap(grokPluginHooks)];
}

export function grokPlugins(): PluginEntry[] {
  const readSkills = grokSkillReader();
  return grokHomePlugins().map((p) => grokPluginRow(p, readSkills));
}

function namedPlugins(config: Record<string, unknown>): PluginToggle[] {
  const { enabled, disabled } = rec(config.plugins);
  const named = (list: unknown, on: boolean): PluginToggle[] =>
    (Array.isArray(list) ? list : []).flatMap((key) => (typeof key === 'string' ? [{ key, enabled: on }] : []));
  // `disabled` comes last, so it wins over `enabled`.
  return [...named(enabled, true), ...named(disabled, false)];
}

export function grokProjectHooks(projectDir: string): HookEntry[] {
  return [
    ...projectHookDir(projectDir, '.grok/hooks'),
    // Grok also runs the hooks in Claude Code's shared repository settings.
    ...projectHooksIn(projectDir, ['.claude/settings.json']),
    ...grokRepoPlugins(projectDir).flatMap(grokPluginHooks),
  ];
}

export function grokProjectPlugins(projectDir: string): PluginEntry[] {
  const plugins = grokRepoPlugins(projectDir);
  const kept = new Set(plugins.map((p) => p.plugin.name));
  // Read only for a repository with a switch: this runs once per project.
  let homePlugins: Map<string, GrokPlugin> | undefined;
  const home = () => (homePlugins ??= new Map(grokHomePlugins().map((p) => [p.plugin.name, p])));
  const switched = projectPluginToggles(projectDir, {
    files: ['.grok/config.toml'],
    // Grok lets a repository turn a plugin of the home directory off, but not on.
    read: (config) => namedPlugins(config).filter((t) => !kept.has(t.key) && !(t.enabled && home().has(t.key))),
    homeConfig: join(grokHome(), 'config.toml'),
    installed: (name) => {
      const copy = home().get(name);
      return copy && grokPluginRow(copy, grokSkillReader());
    },
  });
  const readSkills = grokRepoSkillReader();
  return [...plugins.map((p) => ({ ...grokPluginRow(p, readSkills), enabled: p.enabled })), ...switched];
}
