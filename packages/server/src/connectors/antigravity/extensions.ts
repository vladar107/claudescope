import { join } from 'node:path';
import { antigravityHome } from '../../settings.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { readJsonFile } from '../extensions/config-files.js';
import { antigravityHooks } from '../extensions/hooks.js';
import { readMcpJsonFile } from '../extensions/mcp.js';
import type { PluginBundle } from '../extensions/plugin-bundle.js';
import { antigravityBundle, antigravityInstalledPlugins } from './plugins.js';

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
