import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { grokHome } from '../../settings.js';
import { rec } from '../json.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { filesIn, readJsonFile, readTomlFile, subdirsOf } from '../extensions/config-files.js';
import { readClaudeStyleHooksFile } from '../extensions/hooks.js';
import { mcpServersFrom } from '../extensions/mcp.js';
import { readPluginBundle, type PluginBundle } from '../extensions/plugin-bundle.js';
import {
  pluginSwitches,
  projectPluginToggles,
  type PluginToggle,
  type ToggleOptions,
} from '../extensions/plugin-toggles.js';
import { projectHookDir, projectHooksIn, projectMcpJson, projectMcpKey } from '../project-extensions.js';

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function bundles(): PluginBundle[] {
  const home = grokHome();
  const realHome = realpathOrNull(home) ?? home;
  const dirs = subdirsOf(join(home, 'plugins'))
    .filter((n) => n !== 'marketplaces')
    .map((n) => join(home, 'plugins', n));
  const paths = rec(rec(readTomlFile(join(home, 'config.toml'))).plugins).paths;
  if (Array.isArray(paths)) {
    for (const p of paths) {
      if (typeof p !== 'string' || !isAbsolute(p)) continue;
      const real = realpathOrNull(p);
      if (real === null) continue;
      const rel = relative(realHome, real);
      if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) dirs.push(p);
    }
  }
  const seen = new Set<string>();
  return dirs
    .filter((dir) => {
      const real = realpathOrNull(dir) ?? dir;
      if (seen.has(real)) return false;
      seen.add(real);
      return true;
    })
    .map((dir) => readPluginBundle(dir, { name: basename(dir) }));
}

function scansMcpsOf(vendor: string): boolean {
  const compat = rec(rec(readTomlFile(join(grokHome(), 'config.toml'))).compat);
  return rec(compat[vendor]).mcps !== false;
}

// Grok looks beside its own home, not in CLAUDE_CONFIG_DIR. The file also holds OAuth data: take only this one key.
function claudeJsonServers(): McpServerEntry[] {
  // Without this, Claude Code's servers alone would make Grok look installed.
  if (!existsSync(grokHome()) || !scansMcpsOf('claude')) return [];
  const path = join(dirname(grokHome()), '.claude.json');
  return mcpServersFrom(rec(readJsonFile(path)).mcpServers, { scope: 'user', sourcePath: path });
}

export function grokMcpServers(): McpServerEntry[] {
  const path = join(grokHome(), 'config.toml');
  const config = rec(readTomlFile(path));
  const user = mcpServersFrom(config.mcp_servers, { scope: 'user', sourcePath: path });
  const own = new Set(user.map((s) => s.name));
  const claude = claudeJsonServers().filter((s) => !own.has(s.name));
  // `grok mcp disable` can only record a server defined in another file here.
  const off = new Set(Array.isArray(config.disabled_mcp_servers) ? config.disabled_mcp_servers : []);
  return [...user, ...claude, ...bundles().flatMap((b) => b.mcpServers)].map((s) =>
    off.has(s.name) ? { ...s, enabled: false } : s,
  );
}

export function grokProjectMcpServers(projectDir: string): McpServerEntry[] {
  return [
    ...projectMcpKey(projectDir, ['.grok/config.toml'], 'mcp_servers'),
    ...(scansMcpsOf('claude') ? projectMcpJson(projectDir, ['.mcp.json']) : []),
    ...(scansMcpsOf('cursor') ? projectMcpJson(projectDir, ['.cursor/mcp.json']) : []),
    ...repoBundles(projectDir).flatMap((b) => b.mcpServers),
  ];
}

export function grokHookEntries(): HookEntry[] {
  const user = filesIn(join(grokHome(), 'hooks'), '.json').flatMap((f) =>
    readClaudeStyleHooksFile(f, { scope: 'user' }),
  );
  return [...user, ...bundles().flatMap((b) => b.hooks)];
}

export function grokPlugins(): PluginEntry[] {
  return bundles().map((b) => b.plugin);
}

function namedPlugins(config: Record<string, unknown>): PluginToggle[] {
  const { enabled, disabled } = rec(config.plugins);
  const named = (list: unknown, on: boolean): PluginToggle[] =>
    (Array.isArray(list) ? list : []).flatMap((key) => (typeof key === 'string' ? [{ key, enabled: on }] : []));
  return [...named(enabled, true), ...named(disabled, false)];
}

const projectSwitches = (): Omit<ToggleOptions, 'installed'> => ({
  files: ['.grok/config.toml'],
  read: namedPlugins,
  homeConfig: join(grokHome(), 'config.toml'),
});

function installedCopy(name: string): PluginEntry | undefined {
  const root = join(grokHome(), 'plugins', name);
  return realpathOrNull(root) === null ? undefined : readPluginBundle(root, { name }).plugin;
}

// These plugins are kept in the repository itself, so no home row lists what they bring.
function repoBundles(projectDir: string): PluginBundle[] {
  const dir = join(projectDir, '.grok', 'plugins');
  if (realpathOrNull(dir) === realpathOrNull(join(grokHome(), 'plugins'))) return [];
  const switches = new Map(pluginSwitches(projectDir, projectSwitches()).map((s) => [s.name, s.enabled]));
  return subdirsOf(dir)
    .filter((name) => name !== 'marketplaces')
    .map((name) => {
      const enabled = switches.get(name);
      const bundle = readPluginBundle(join(dir, name), { name }, enabled);
      return enabled ? { ...bundle, plugin: { ...bundle.plugin, enabled } } : bundle;
    });
}

export function grokProjectHooks(projectDir: string): HookEntry[] {
  return [
    ...projectHookDir(projectDir, '.grok/hooks'),
    // Grok also runs the hooks in Claude Code's shared repository settings.
    ...projectHooksIn(projectDir, ['.claude/settings.json']),
    ...repoBundles(projectDir).flatMap((b) => b.hooks),
  ];
}

export function grokProjectPlugins(projectDir: string): PluginEntry[] {
  const kept = repoBundles(projectDir).map((b) => b.plugin);
  const keptNames = new Set(kept.map((p) => p.name));
  const switched = projectPluginToggles(projectDir, { ...projectSwitches(), installed: installedCopy });
  return [...kept, ...switched.filter((p) => !keptNames.has(p.name))];
}
