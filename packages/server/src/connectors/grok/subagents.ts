import { join } from 'node:path';
import { grokHome } from '../../settings.js';
import { readAgentDir } from '../agent-md.js';
import { projectAgentsIn } from '../project-extensions.js';
import type { SubagentEntry } from '../types.js';
import { grokPluginSubagents, grokRepoPluginSubagents } from './plugin-contents.js';
import { grokHomePlugins, grokRepoPlugins } from './plugins.js';

export function grokSubagents(): SubagentEntry[] {
  return [
    ...readAgentDir({ dir: join(grokHome(), 'agents'), origin: 'user' }),
    ...grokPluginSubagents(grokHomePlugins().filter((p) => p.enabled)),
  ];
}

export function grokProjectSubagents(projectDir: string): SubagentEntry[] {
  return [
    ...projectAgentsIn(projectDir, ['.grok/agents']),
    ...grokRepoPluginSubagents(grokRepoPlugins(projectDir).filter((p) => p.enabled)),
  ];
}
