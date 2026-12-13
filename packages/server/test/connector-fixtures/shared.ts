import type { CanonicalRow } from '../../src/connectors/canonical.js';

export const SKILL = 'now';
export const AGENT = 'scout';
export const MCP_SERVER = 'team.docs';
export const MCP_TOOL = 'search';

export interface SignalFixtures {
  toolError: () => Promise<CanonicalRow[]>;
  skillLoad: () => Promise<CanonicalRow[]>;
  skillLoadShape: 'native-call' | 'file-read' | 'none';
  subagentSpawn: () => Promise<CanonicalRow[]>;
  mcpCall?: () => Promise<CanonicalRow[]>;
}

export function sourceDir(envVar: string): string {
  const dir = process.env[envVar];
  if (!dir) throw new Error(`${envVar} is not set: is sandbox-env.ts in setupFiles?`);
  return dir;
}
