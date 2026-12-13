/**
 * What every connector fixture module shares. Each TypeScript-normalizer
 * connector has one module here building ONE minimal session per signal in that
 * agent's own shape; the `connector-*-signal.test.ts` rule tests run them all.
 * Fixtures write into the connector's source dir from the env, which
 * `sandbox-env.ts` points into a throwaway home.
 */

import type { CanonicalRow } from '../../src/connectors/canonical.js';

/** The skill every `skillLoad` fixture loads, however its agent records it. */
export const SKILL = 'now';
/** The subagent every `subagentSpawn` fixture spawns, however its agent records it. */
export const AGENT = 'scout';
/** The configured MCP server every `mcpCall` fixture calls; the dot must be reduced the same way on both sides. */
export const MCP_SERVER = 'team.docs';
/** The tool every `mcpCall` fixture calls on `MCP_SERVER`. */
export const MCP_TOOL = 'search';

export interface SignalFixtures {
  /** A session with ONE failed tool call (a format without the signal records it its own way). */
  toolError: () => Promise<CanonicalRow[]>;
  /** A session with ONE load of `SKILL`. */
  skillLoad: () => Promise<CanonicalRow[]>;
  /** How the agent records a skill load: a call of its own, a read of the skill's SKILL.md, or not at all. */
  skillLoadShape: 'native-call' | 'file-read' | 'none';
  /** A session with ONE spawn of `AGENT` (or what the agent does instead of a spawn). */
  subagentSpawn: () => Promise<CanonicalRow[]>;
  /** A session with ONE call of `MCP_TOOL` on `MCP_SERVER`; present exactly for agents in `MCP_INVOCATION_SIGNAL`. */
  mcpCall?: () => Promise<CanonicalRow[]>;
}

/** The connector's source dir, as the sandbox (or the test) set it. */
export function sourceDir(envVar: string): string {
  const dir = process.env[envVar];
  if (!dir) throw new Error(`${envVar} is not set: is sandbox-env.ts in setupFiles?`);
  return dir;
}
