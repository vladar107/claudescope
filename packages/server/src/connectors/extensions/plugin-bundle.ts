import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { rec, str } from '../json.js';
import { readPluginSkills } from '../plugin-skills.js';
import type { HookEntry, McpServerEntry, PluginEntry } from '../types.js';
import { isReadableRepoConfig, readJsonFile } from './config-files.js';
import { claudeStyleHooks, readClaudeStyleHooksFile } from './hooks.js';
import { mcpServersFrom, readMcpJsonFile } from './mcp.js';

const MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'plugin.json'];

export interface PluginBundle {
  plugin: PluginEntry;
  mcpServers: McpServerEntry[];
  hooks: HookEntry[];
}

function insideRoot(root: string, p: string): string | undefined {
  if (p === '' || isAbsolute(p)) return undefined;
  const abs = resolve(root, p);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return undefined;
  }
  const rel = relative(realpathSync(root), real);
  return rel.startsWith('..') || isAbsolute(rel) ? undefined : abs;
}

function declaredPaths(root: string, decl: unknown): string[] | undefined {
  const paths = typeof decl === 'string' ? [decl] : Array.isArray(decl) ? decl : undefined;
  return paths
    ?.map((p) => (typeof p === 'string' ? insideRoot(root, p) : undefined))
    .filter((p): p is string => p !== undefined && isReadableRepoConfig(p));
}

function readManifests(root: string): Array<{ path: string; data: Record<string, unknown> }> {
  const out: Array<{ path: string; data: Record<string, unknown> }> = [];
  for (const name of MANIFESTS) {
    const path = join(root, name);
    if (!isReadableRepoConfig(path)) continue;
    const data = readJsonFile(path);
    if (data && typeof data === 'object' && !Array.isArray(data)) out.push({ path, data: data as Record<string, unknown> });
  }
  return out;
}

function bundleMcp(root: string, manifests: ReturnType<typeof readManifests>, plugin: SkillPlugin): McpServerEntry[] {
  const src = { scope: 'plugin' as const, plugin };
  for (const m of manifests) {
    const decl = m.data.mcpServers;
    const paths = declaredPaths(root, decl);
    if (paths) return paths.flatMap((p) => readMcpJsonFile(p, src));
    if (decl && typeof decl === 'object') return mcpServersFrom(decl, { ...src, sourcePath: m.path });
  }
  for (const name of ['.mcp.json', 'mcp.json']) {
    const path = join(root, name);
    if (isReadableRepoConfig(path)) return readMcpJsonFile(path, src);
  }
  return [];
}

function bundleHooks(root: string, manifests: ReturnType<typeof readManifests>, plugin: SkillPlugin): HookEntry[] {
  const src = { scope: 'plugin' as const, plugin };
  for (const m of manifests) {
    const decl = m.data.hooks;
    const paths = declaredPaths(root, decl);
    if (paths) return paths.flatMap((p) => readClaudeStyleHooksFile(p, src));
    if (decl && typeof decl === 'object') {
      const inline = rec(decl);
      return claudeStyleHooks('hooks' in inline ? inline.hooks : inline, { ...src, sourcePath: m.path });
    }
  }
  const path = join(root, 'hooks', 'hooks.json');
  return isReadableRepoConfig(path) ? readClaudeStyleHooksFile(path, src) : [];
}

export function readPluginBundle(root: string, plugin: SkillPlugin, enabled?: boolean): PluginBundle {
  const manifests = readManifests(root);
  const off = enabled === false ? { enabled: false } : {};
  const mcpServers = bundleMcp(root, manifests, plugin).map((s) => ({ ...s, ...off }));
  const hooks = bundleHooks(root, manifests, plugin).map((h) => ({ ...h, ...off }));
  const skills = readPluginSkills(root, plugin).length;
  const description = manifests.map((m) => str(m.data.description)).find((d) => d !== '');
  return {
    plugin: {
      name: plugin.name,
      ...(plugin.marketplace ? { marketplace: plugin.marketplace } : {}),
      ...(plugin.version ? { version: plugin.version } : {}),
      ...(description ? { description } : {}),
      kind: 'bundle',
      ...(enabled === false ? { enabled: false } : {}),
      contents: { skills, mcpServers: mcpServers.length, hooks: hooks.length },
      sourcePath: root,
    },
    mcpServers,
    hooks,
  };
}
