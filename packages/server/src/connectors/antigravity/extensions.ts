import { join } from 'node:path';
import { antigravityHome } from '../../settings.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { readJsonFile } from '../extensions/config-files.js';
import { antigravityHooks } from '../extensions/hooks.js';
import { readMcpJsonFile } from '../extensions/mcp.js';
import type { PluginBundle } from '../extensions/plugin-bundle.js';
import { mcpToolPrefix } from '../tool-names.js';
import { projectMcpJson, readRepoConfig } from '../project-extensions.js';
import { antigravityBundle, antigravityInstalledPlugins, antigravityRepoPlugins } from './plugins.js';

function bundles(): PluginBundle[] {
  return antigravityInstalledPlugins().map(antigravityBundle);
}

export function antigravityMcpConfigPath(): string {
  return join(antigravityHome(), 'config', 'mcp_config.json');
}

export function antigravityHooksPath(): string {
  return join(antigravityHome(), 'config', 'hooks.json');
}

export function antigravityMcpServers(): McpServerEntry[] {
  return [
    ...readMcpJsonFile(antigravityMcpConfigPath(), { scope: 'user' }),
    ...bundles().flatMap((b) => b.mcpServers),
  ];
}

export function antigravityHookEntries(): HookEntry[] {
  const path = antigravityHooksPath();
  return [
    ...antigravityHooks(readJsonFile(path), { scope: 'user', sourcePath: path }),
    ...bundles().flatMap((b) => b.hooks),
  ];
}

export function antigravityPlugins(): PluginEntry[] {
  return bundles().map((b) => b.plugin);
}

// These plugins are kept in the repository itself, so no home row lists what they bring.
function repoBundles(projectDir: string): PluginBundle[] {
  return antigravityRepoPlugins(projectDir).map(antigravityBundle);
}

export function antigravityProjectMcpServers(projectDir: string): McpServerEntry[] {
  return [
    ...projectMcpJson(projectDir, ['.agents/mcp_config.json']),
    ...repoBundles(projectDir).flatMap((b) => b.mcpServers),
  ];
}

export function antigravityProjectHooks(projectDir: string): HookEntry[] {
  const path = join(projectDir, '.agents', 'hooks.json');
  return [
    ...antigravityHooks(readRepoConfig(path), { scope: 'project', sourcePath: path }),
    ...repoBundles(projectDir).flatMap((b) => b.hooks),
  ];
}

export function antigravityProjectPlugins(projectDir: string): PluginEntry[] {
  return repoBundles(projectDir).map((b) => b.plugin);
}

// agy registers a plugin's server as `<plugin directory>_<server>`.
export function antigravityMcpToolPrefix(server: McpServerEntry): string {
  return mcpToolPrefix(server.plugin ? { ...server, name: `${server.plugin.name}_${server.name}` } : server);
}
