import { join } from 'node:path';
import { antigravityHome } from '../../settings.js';
import { readAgentDirs, type AgentDirSpec } from '../agent-md.js';
import type { SubagentEntry } from '../types.js';
import { antigravityEnabledPlugins } from './plugins.js';

export function antigravitySubagents(): SubagentEntry[] {
  const base: Omit<AgentDirSpec, 'dir' | 'origin'> = {
    dirFile: 'agent.md',
    include: (fm) => fm.subagent !== 'false',
  };
  return readAgentDirs([
    { ...base, dir: join(antigravityHome(), 'config', 'agents'), origin: 'user' },
    ...antigravityEnabledPlugins().map(({ root, plugin }) => ({
      ...base,
      dir: join(root, 'agents'),
      origin: 'plugin' as const,
      plugin,
    })),
  ]);
}
