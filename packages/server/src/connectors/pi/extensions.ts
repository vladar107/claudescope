import { existsSync } from 'node:fs';
import { basename, extname, isAbsolute, join } from 'node:path';
import { piHome } from '../../settings.js';
import { rec } from '../json.js';
import type { McpServerEntry, PluginEntry } from '../types.js';
import { filesIn, readJsonFile, repoFilesIn, subdirsOf } from '../extensions/config-files.js';
import { mcpServersFrom } from '../extensions/mcp.js';
import { sanitizeSource } from '../extensions/redact.js';
import { projectMcpFrom, readRepoConfig } from '../project-extensions.js';
import { contractHome } from '../../util/paths.js';

export function piMcpConfigPath(): string {
  return join(piHome(), 'mcp.json');
}

// An entry without these only overrides a server defined in another file; it is not a server itself.
function piServerMap(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(rec(config.mcpServers)).filter(([, v]) => ['command', 'url', 'type'].some((k) => k in rec(v))),
  );
}

export function piMcpServers(): McpServerEntry[] {
  const path = piMcpConfigPath();
  return mcpServersFrom(piServerMap(rec(readJsonFile(path))), { scope: 'user', sourcePath: path });
}

export function piProjectMcpServers(projectDir: string): McpServerEntry[] {
  return projectMcpFrom(projectDir, ['.pi/mcp.json'], piServerMap);
}

function pluginsIn(dir: string, listFiles = filesIn): PluginEntry[] {
  const out: PluginEntry[] = [];

  const settingsPath = join(dir, 'settings.json');
  const packages = readRepoConfig(settingsPath).packages;
  if (Array.isArray(packages)) {
    for (const p of packages) {
      const source = typeof p === 'string' ? p : rec(p).source;
      if (typeof source !== 'string') continue;
      out.push({ name: sanitizeSource(isAbsolute(source) ? contractHome(source) : source), kind: 'package', sourcePath: settingsPath });
    }
  }

  const extDir = join(dir, 'extensions');
  for (const ext of ['.ts', '.js']) {
    for (const file of listFiles(extDir, ext)) {
      out.push({ name: basename(file, extname(file)), kind: 'file', sourcePath: file });
    }
  }
  for (const sub of subdirsOf(extDir)) {
    const index = ['index.ts', 'index.js'].map((f) => join(extDir, sub, f)).find((f) => existsSync(f));
    if (index) out.push({ name: sub, kind: 'file', sourcePath: index });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function piPlugins(): PluginEntry[] {
  return pluginsIn(piHome());
}

export function piProjectPlugins(projectDir: string): PluginEntry[] {
  return pluginsIn(join(projectDir, '.pi'), repoFilesIn);
}
