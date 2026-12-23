import { basename, extname, join } from 'node:path';
import { opencodeConfigDir } from '../../settings.js';
import { rec, str } from '../json.js';
import type { McpServerEntry, PluginEntry } from '../types.js';
import { filesIn, readJsonFile, repoFilesIn } from '../extensions/config-files.js';
import { mcpServersFrom } from '../extensions/mcp.js';
import { sanitizeSource } from '../extensions/redact.js';
import { projectMcpFrom, readRepoConfig } from '../project-extensions.js';

const CONFIG_FILES = ['opencode.json', 'opencode.jsonc'];
export const OPENCODE_PROJECT_CONFIGS = [
  'opencode.json',
  'opencode.jsonc',
  '.opencode/opencode.json',
  '.opencode/opencode.jsonc',
];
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

// A V1 server may itself be named `servers` or `timeout`; a scalar `type` or `enabled` marks it as one.
function isServerEntry(value: unknown): boolean {
  const entry = rec(value);
  return ['type', 'enabled'].some((k) => k in entry && (entry[k] === null || typeof entry[k] !== 'object'));
}

// V1 keeps servers directly under `mcp`, V2 under `mcp.servers` beside a `timeout` object, and
// opencode accepts both in one file with the V2 entry winning.
function opencodeServerMap(config: Record<string, unknown>): Record<string, unknown> {
  const { servers, timeout, ...direct } = rec(config.mcp);
  return {
    ...direct,
    ...(isServerEntry(timeout) ? { timeout } : {}),
    ...(isServerEntry(servers) ? { servers } : rec(servers)),
  };
}

export function opencodeProjectMcpServers(projectDir: string): McpServerEntry[] {
  return projectMcpFrom(projectDir, OPENCODE_PROJECT_CONFIGS, opencodeServerMap);
}

export function opencodeMcpServers(): McpServerEntry[] {
  return configs().flatMap(({ path, config }) => mcpServersFrom(opencodeServerMap(config), { scope: 'user', sourcePath: path }));
}

// V1 writes `spec` or `[spec, options]`, V2 `spec` or `{ package, options }`. Options can hold secrets.
function pluginSpec(entry: unknown): string {
  return str(Array.isArray(entry) ? entry[0] : entry) || str(rec(entry).package);
}

interface PluginSources {
  configs: { path: string; config: Record<string, unknown> }[];
  dirs: string[];
  listFiles: typeof filesIn;
}

function pluginsFrom({ configs, dirs, listFiles }: PluginSources): PluginEntry[] {
  const out: PluginEntry[] = [];
  for (const { path, config } of configs) {
    for (const entry of [config.plugin, config.plugins].flatMap((list) => (Array.isArray(list) ? list : []))) {
      const spec = pluginSpec(entry);
      if (!spec) continue;
      out.push({ ...splitSpec(sanitizeSource(spec)), kind: 'package', sourcePath: path });
    }
  }
  for (const dir of dirs) {
    for (const ext of ['.js', '.ts']) {
      for (const file of listFiles(dir, ext)) {
        out.push({ name: basename(file, extname(file)), kind: 'file', sourcePath: file });
      }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function opencodePlugins(): PluginEntry[] {
  return pluginsFrom({
    configs: configs(),
    dirs: PLUGIN_DIRS.map((d) => join(opencodeConfigDir(), d)),
    listFiles: filesIn,
  });
}

export function opencodeProjectPlugins(projectDir: string): PluginEntry[] {
  return pluginsFrom({
    configs: OPENCODE_PROJECT_CONFIGS.map((rel) => join(projectDir, rel)).map((path) => ({
      path,
      config: readRepoConfig(path),
    })),
    dirs: PLUGIN_DIRS.map((d) => join(projectDir, '.opencode', d)),
    listFiles: repoFilesIn,
  });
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
