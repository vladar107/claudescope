import { join } from 'node:path';
import { junieHome } from '../../settings.js';
import { readAgentDir } from '../agent-md.js';
import type { SubagentEntry } from '../types.js';

export function junieSubagents(): SubagentEntry[] {
  return readAgentDir({ dir: join(junieHome(), 'agents'), origin: 'user' });
}
