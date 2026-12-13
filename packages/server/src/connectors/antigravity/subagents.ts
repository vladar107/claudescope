import { join } from 'node:path';
import { antigravityHome } from '../../settings.js';
import { readAgentDir } from '../agent-md.js';
import type { SubagentEntry } from '../types.js';

export function antigravitySubagents(): SubagentEntry[] {
  return readAgentDir({
    dir: join(antigravityHome(), 'config', 'agents'),
    origin: 'user',
    dirFile: 'agent.md',
    include: (fm) => fm.subagent !== 'false',
  });
}
