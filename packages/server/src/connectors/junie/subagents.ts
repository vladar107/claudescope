import { join } from 'node:path';
import { junieHome } from '../../settings.js';
import { readAgentDir } from '../agent-md.js';
import { projectAgentsIn } from '../project-extensions.js';
import type { SubagentEntry } from '../types.js';

export function junieSubagents(): SubagentEntry[] {
  return readAgentDir({ dir: join(junieHome(), 'agents'), origin: 'user' });
}

export function junieProjectSubagents(projectDir: string): SubagentEntry[] {
  return projectAgentsIn(projectDir, ['.junie/agents'], { recursive: true, maxDepth: 1 });
}
