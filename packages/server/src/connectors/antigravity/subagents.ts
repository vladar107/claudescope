import { join } from 'node:path';
import { antigravityHome } from '../../settings.js';
import { readAgentDirs, type AgentFrontmatter } from '../agent-md.js';
import { projectAgentsIn } from '../project-extensions.js';
import type { SubagentEntry } from '../types.js';
import { antigravityEnabledPlugins } from './plugins.js';

const DEFINITIONS = { dirFile: 'agent.md', include: (fm: AgentFrontmatter) => fm.subagent !== 'false' };

export function antigravitySubagents(): SubagentEntry[] {
  return readAgentDirs([
    { ...DEFINITIONS, dir: join(antigravityHome(), 'config', 'agents'), origin: 'user' },
    ...antigravityEnabledPlugins().map(({ root, plugin }) => ({
      ...DEFINITIONS,
      dir: join(root, 'agents'),
      origin: 'plugin' as const,
      plugin,
    })),
  ]);
}

export function antigravityProjectSubagents(projectDir: string): SubagentEntry[] {
  return projectAgentsIn(projectDir, ['.agents/agents'], DEFINITIONS);
}
