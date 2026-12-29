import { join } from 'node:path';
import { antigravityHome } from '../../settings.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { readJsonFile } from '../extensions/config-files.js';
import { antigravityHooks } from '../extensions/hooks.js';
import { readMcpJsonFile } from '../extensions/mcp.js';
import { mcpToolPrefix } from '../tool-names.js';
import { projectMcpJson, readRepoConfig } from '../project-extensions.js';
import {
  antigravityInstalledPlugins,
  antigravityPluginConfig,
  antigravityPluginRows,
  antigravityRepoPlugins,
} from './plugins.js';

export function antigravityMcpConfigPath(): string {
  return join(antigravityHome(), 'config', 'mcp_config.json');
}

export function antigravityHooksPath(): string {
  return join(antigravityHome(), 'config', 'hooks.json');
}

export function antigravityMcpServers(): McpServerEntry[] {
  return [
    ...readMcpJsonFile(antigravityMcpConfigPath(), { scope: 'user' }),
    ...antigravityInstalledPlugins().flatMap((p) => antigravityPluginConfig(p).mcpServers),
  ];
}

export function antigravityHookEntries(): HookEntry[] {
  const path = antigravityHooksPath();
  return [
    ...antigravityHooks(readJsonFile(path), { scope: 'user', sourcePath: path }),
    ...antigravityInstalledPlugins().flatMap((p) => antigravityPluginConfig(p).hooks),
  ];
}

export function antigravityPlugins(): PluginEntry[] {
  return antigravityPluginRows(antigravityInstalledPlugins());
}

export function antigravityProjectMcpServers(projectDir: string): McpServerEntry[] {
  return [
    ...projectMcpJson(projectDir, ['.agents/mcp_config.json']),
    ...antigravityRepoPlugins(projectDir).flatMap((p) => antigravityPluginConfig(p).mcpServers),
  ];
}

export function antigravityProjectHooks(projectDir: string): HookEntry[] {
  const path = join(projectDir, '.agents', 'hooks.json');
  return [
    ...antigravityHooks(readRepoConfig(path), { scope: 'project', sourcePath: path }),
    ...antigravityRepoPlugins(projectDir).flatMap((p) => antigravityPluginConfig(p).hooks),
  ];
}

export function antigravityProjectPlugins(projectDir: string): PluginEntry[] {
  return antigravityPluginRows(antigravityRepoPlugins(projectDir));
}

// agy registers a plugin's server as `<plugin directory>_<server>`.
export function antigravityMcpToolPrefix(server: McpServerEntry): string {
  return mcpToolPrefix(server.plugin ? { ...server, name: `${server.plugin.name}_${server.name}` } : server);
}
