import { join } from 'node:path';
import { piHome } from '../../settings.js';
import { readAgentDir } from '../agent-md.js';
import { projectAgentsIn } from '../project-extensions.js';
import type { SubagentEntry } from '../types.js';

export function piSubagents(): SubagentEntry[] {
  return readAgentDir({ dir: join(piHome(), 'agents'), origin: 'user' });
}

export function piProjectSubagents(projectDir: string): SubagentEntry[] {
  // A `.chain.md` file next to the agents describes a sequence of them, not an agent.
  return projectAgentsIn(projectDir, ['.pi/agents'], {
    recursive: true,
    include: (_fm, id) => !id.endsWith('.chain'),
  });
}
