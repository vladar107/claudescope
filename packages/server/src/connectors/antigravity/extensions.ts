import { join } from 'node:path';
import { antigravityHome } from '../../settings.js';
import type { McpServerEntry } from '../types.js';
import { readMcpJsonFile } from '../extensions/mcp.js';

export function antigravityMcpConfigPath(): string {
  return join(antigravityHome(), 'config', 'mcp_config.json');
}

export function antigravityMcpServers(): McpServerEntry[] {
  return readMcpJsonFile(antigravityMcpConfigPath(), { scope: 'user' });
}
