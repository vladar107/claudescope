import { join } from 'node:path';
import { codexHome } from '../../settings.js';
import { rec } from '../json.js';
import { readTomlFile } from '../extensions/config-files.js';
import { claudeStyleHooks, readClaudeStyleHooksFile } from '../extensions/hooks.js';
import { mcpServersFrom } from '../extensions/mcp.js';
import { readPluginBundle, type PluginBundle } from '../extensions/plugin-bundle.js';
import { projectPluginToggles, type PluginToggle } from '../extensions/plugin-toggles.js';
import { projectHooksIn } from '../project-extensions.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { newestVersionDir, subdirs } from './skills.js';

function configPath(): string {
  return join(codexHome(), 'config.toml');
}

function pluginCache(): string {
  return join(codexHome(), 'plugins', 'cache');
}

function bundles(): PluginBundle[] {
  const enabled = rec(rec(readTomlFile(configPath())).plugins);
  const cache = pluginCache();
  const out: PluginBundle[] = [];
  for (const marketplace of subdirs(cache)) {
    for (const name of subdirs(join(cache, marketplace))) {
      const pluginDir = join(cache, marketplace, name);
      let version: string | undefined;
      try {
        version = newestVersionDir(pluginDir);
      } catch {
        continue;
      }
      if (!version) continue;
      const off = rec(enabled[`${name}@${marketplace}`]).enabled === false;
      out.push(readPluginBundle(join(pluginDir, version), { name, marketplace, version }, off ? false : undefined));
    }
  }
  return out;
}

export function codexMcpServers(): McpServerEntry[] {
  const path = configPath();
  const servers = mcpServersFrom(rec(readTomlFile(path)).mcp_servers, { scope: 'user', sourcePath: path });
  return [...servers, ...bundles().flatMap((b) => b.mcpServers)];
}

export function codexHooks(): HookEntry[] {
  const path = configPath();
  return [
    ...readClaudeStyleHooksFile(join(codexHome(), 'hooks.json'), { scope: 'user' }),
    ...claudeStyleHooks(rec(readTomlFile(path)).hooks, { scope: 'user', sourcePath: path }),
    ...bundles().flatMap((b) => b.hooks),
  ];
}

export function codexPlugins(): PluginEntry[] {
  return bundles().map((b) => b.plugin);
}

export function codexProjectHooks(projectDir: string): HookEntry[] {
  return projectHooksIn(projectDir, ['.codex/hooks.json', '.codex/config.toml']);
}

function installedCopy(name: string, marketplace: string | undefined): PluginEntry | undefined {
  if (!marketplace) return undefined;
  const pluginDir = join(pluginCache(), marketplace, name);
  try {
    const version = newestVersionDir(pluginDir);
    return version ? readPluginBundle(join(pluginDir, version), { name, marketplace, version }).plugin : undefined;
  } catch {
    return undefined;
  }
}

function pluginTables(config: Record<string, unknown>): PluginToggle[] {
  return Object.entries(rec(config.plugins)).flatMap(([key, table]) => {
    const { enabled } = rec(table);
    return typeof enabled === 'boolean' ? [{ key, enabled }] : [];
  });
}

export function codexProjectPlugins(projectDir: string): PluginEntry[] {
  return projectPluginToggles(projectDir, {
    files: ['.codex/config.toml'],
    read: pluginTables,
    installed: installedCopy,
    homeConfig: configPath(),
  });
}
