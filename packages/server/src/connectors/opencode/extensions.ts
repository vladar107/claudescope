import { basename, extname, join } from 'node:path';
import { opencodeConfigDir } from '../../settings.js';
import { rec } from '../json.js';
import type { McpServerEntry, PluginEntry } from '../types.js';
import { filesIn, readJsonFile } from '../extensions/config-files.js';
import { mcpServersFrom } from '../extensions/mcp.js';
import { sanitizeSource } from '../extensions/redact.js';

const CONFIG_FILES = ['opencode.json', 'opencode.jsonc'];
const PLUGIN_DIRS = ['plugins', 'plugin'];

function configs(): { path: string; config: Record<string, unknown> }[] {
  return CONFIG_FILES.map((f) => join(opencodeConfigDir(), f))
    .map((path) => ({ path, config: rec(readJsonFile(path)) }))
    .filter((c) => Object.keys(c.config).length > 0);
}

function splitSpec(spec: string): { name: string; version?: string } {
  const at = spec.lastIndexOf('@');
  if (at <= 0) return { name: spec };
  const version = spec.slice(at + 1);
  return version && !version.includes('/') ? { name: spec, version } : { name: spec };
}

export function opencodeMcpServers(): McpServerEntry[] {
  return configs().flatMap(({ path, config }) => mcpServersFrom(config.mcp, { scope: 'user', sourcePath: path }));
}

export function opencodePlugins(): PluginEntry[] {
  const out: PluginEntry[] = [];
  for (const { path, config } of configs()) {
    if (!Array.isArray(config.plugin)) continue;
    for (const spec of config.plugin) {
      if (typeof spec !== 'string') continue;
      out.push({ ...splitSpec(sanitizeSource(spec)), kind: 'package', sourcePath: path });
    }
  }
  for (const dir of PLUGIN_DIRS) {
    for (const ext of ['.js', '.ts']) {
      for (const file of filesIn(join(opencodeConfigDir(), dir), ext)) {
        out.push({ name: basename(file, extname(file)), kind: 'file', sourcePath: file });
      }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function opencodeMcpToolPrefix(server: McpServerEntry): string {
  return `${server.name.replace(/[^a-zA-Z0-9_-]/g, '_')}_`;
}

export function opencodeRefusalKindSql(textExpr: string): string {
  const t = `ltrim(${textExpr})`;
  return `CASE
    WHEN regexp_matches(${t}, '^(Error: )?The user rejected permission to use this specific tool call') THEN 'user'
    WHEN regexp_matches(${t}, '^(Error: )?The user has specified a rule which prevents you from using this specific tool call') THEN 'permission rule'
  END`;
}
