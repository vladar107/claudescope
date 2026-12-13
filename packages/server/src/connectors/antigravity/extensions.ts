/**
 * Antigravity MCP servers — read live from `<antigravityHome>/config/
 * mcp_config.json` (`mcpServers` of `{ command, args, env }` or
 * `{ serverUrl, headers }`), never indexed. Shared by the CLI and the desktop
 * app.
 *
 * STRICTLY READ-ONLY with respect to ~/.gemini — files are only ever read.
 */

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
