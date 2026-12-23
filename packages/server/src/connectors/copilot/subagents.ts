import { join } from 'node:path';
import { copilotHome } from '../../settings.js';
import { readAgentDir } from '../agent-md.js';
import { projectAgentsIn } from '../project-extensions.js';
import type { SubagentEntry } from '../types.js';

const DEFINITIONS = { suffixes: ['.agent.md', '.md'], nameFromFile: true };

export function copilotSubagents(): SubagentEntry[] {
  return readAgentDir({ ...DEFINITIONS, dir: join(copilotHome(), 'agents'), origin: 'user' });
}

export function copilotProjectSubagents(projectDir: string): SubagentEntry[] {
  return projectAgentsIn(projectDir, ['.github/agents'], DEFINITIONS);
}
