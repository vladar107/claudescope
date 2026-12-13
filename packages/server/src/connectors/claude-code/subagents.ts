import { statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { SkillPlugin } from '@claudescope/shared';
import { claudeHome } from '../../settings.js';
import { readAgentDir, readAgentFile, type AgentDirSpec } from '../agent-md.js';
import { manifestPaths, readManifests } from '../plugin-skills.js';
import type { SubagentEntry } from '../types.js';
import { readInstalledPlugins } from './skills.js';

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readPluginAgents(root: string, plugin: SkillPlugin): SubagentEntry[] {
  const base: Omit<AgentDirSpec, 'dir'> = {
    origin: 'plugin',
    plugin,
    namePrefix: `${plugin.name}:`,
    recursive: true,
    namespaceSubdirs: true,
  };
  const declared = readManifests(root).flatMap((m) => manifestPaths(root, m.agents));
  if (declared.length === 0) return readAgentDir({ ...base, dir: join(root, 'agents') });

  const out: SubagentEntry[] = [];
  for (const path of declared) {
    if (isDir(path)) {
      out.push(...readAgentDir({ ...base, dir: path }));
    } else {
      const entry = readAgentFile(path, base);
      if (entry) out.push(entry);
    }
  }
  return out;
}

function pluginAgents(): SubagentEntry[] {
  const out: SubagentEntry[] = [];
  for (const [key, installs] of Object.entries(readInstalledPlugins())) {
    const [name, marketplace] = key.split('@');
    if (!name || !Array.isArray(installs)) continue;
    for (const install of installs) {
      if (typeof install?.installPath !== 'string' || !isAbsolute(install.installPath)) continue;
      const plugin: SkillPlugin = {
        name,
        ...(marketplace ? { marketplace } : {}),
        ...(install.version ? { version: install.version } : {}),
      };
      out.push(...readPluginAgents(install.installPath, plugin));
    }
  }
  return out;
}

export function claudeCodeSubagents(): SubagentEntry[] {
  const user = readAgentDir({
    dir: join(claudeHome(), 'agents'),
    origin: 'user',
    recursive: true,
    include: (fm) => fm.name !== undefined,
  });
  return [...user.map((e) => ({ ...e, aliases: [] })), ...pluginAgents()];
}
