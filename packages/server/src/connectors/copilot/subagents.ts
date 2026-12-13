import { join } from 'node:path';
import { copilotHome } from '../../settings.js';
import { readAgentDir } from '../agent-md.js';
import type { SubagentEntry } from '../types.js';

export function copilotSubagents(): SubagentEntry[] {
  return readAgentDir({
    dir: join(copilotHome(), 'agents'),
    origin: 'user',
    suffixes: ['.agent.md', '.md'],
    nameFromFile: true,
  });
}
