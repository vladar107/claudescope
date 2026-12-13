import { join } from 'node:path';
import { freehandHome } from '../../settings.js';
import { rec } from '../json.js';
import type { HookEntry, McpServerEntry } from '../types.js';
import { readJsonFile } from '../extensions/config-files.js';
import { freehandHooks } from '../extensions/hooks.js';
import { mcpServersFrom } from '../extensions/mcp.js';

function configPath(): string {
  return join(freehandHome(), 'config.json');
}

export function freehandMcpServers(): McpServerEntry[] {
  const path = configPath();
  return mcpServersFrom(rec(readJsonFile(path)).mcp_servers, { scope: 'user', sourcePath: path });
}

export function freehandHookEntries(): HookEntry[] {
  const path = configPath();
  return freehandHooks(rec(readJsonFile(path)).hooks, { scope: 'user', sourcePath: path });
}
