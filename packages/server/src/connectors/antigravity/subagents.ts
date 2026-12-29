import { join } from 'node:path';
import { antigravityHome } from '../../settings.js';
import { readAgentDirs, type AgentDirSpec, type AgentFrontmatter } from '../agent-md.js';
import { firstToRead, projectAgentsIn } from '../project-extensions.js';
import type { SubagentEntry } from '../types.js';
import { antigravityEnabledPlugins, antigravityEnabledRepoPlugins, type AntigravityPlugin } from './plugins.js';

const DEFINITIONS = { dirFile: 'agent.md', include: (fm: AgentFrontmatter) => fm.subagent !== 'false' };

const agentsOf = ({ root, plugin }: AntigravityPlugin): AgentDirSpec => ({
  ...DEFINITIONS,
  dir: join(root, 'agents'),
  origin: 'plugin',
  plugin,
});

export function antigravitySubagents(): SubagentEntry[] {
  return readAgentDirs([
    { ...DEFINITIONS, dir: join(antigravityHome(), 'config', 'agents'), origin: 'user' },
    ...antigravityEnabledPlugins().map(agentsOf),
  ]);
}

export function antigravityProjectSubagents(projectDir: string): SubagentEntry[] {
  const unread = firstToRead();
  const kept = antigravityEnabledRepoPlugins(projectDir).map(agentsOf);
  return [
    ...projectAgentsIn(projectDir, ['.agents/agents'], DEFINITIONS),
    ...readAgentDirs(kept.filter(({ dir }) => unread(dir))),
  ];
}
