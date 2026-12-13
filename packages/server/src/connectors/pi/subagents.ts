import { join } from 'node:path';
import { piHome } from '../../settings.js';
import { readAgentDir } from '../agent-md.js';
import type { SubagentEntry } from '../types.js';

export function piSubagents(): SubagentEntry[] {
  return readAgentDir({ dir: join(piHome(), 'agents'), origin: 'user' });
}
