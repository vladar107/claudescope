import { join } from 'node:path';
import { grokHome } from '../../settings.js';
import { readAgentDir } from '../agent-md.js';
import { projectAgentsIn } from '../project-extensions.js';
import type { SubagentEntry } from '../types.js';

export function grokSubagents(): SubagentEntry[] {
  return readAgentDir({ dir: join(grokHome(), 'agents'), origin: 'user' });
}

export function grokProjectSubagents(projectDir: string): SubagentEntry[] {
  return projectAgentsIn(projectDir, ['.grok/agents']);
}
