/**
 * What every connector fixture module shares. Each TypeScript-normalizer
 * connector has one module here building ONE minimal session per signal in that
 * agent's own shape; the `connector-*-signal.test.ts` rule tests run them all.
 * Fixtures write into the connector's source dir from the env, which
 * `sandbox-env.ts` points into a throwaway home.
 */

import type { CanonicalRow } from '../../src/connectors/canonical.js';

export const jsonl = (rows: unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
export const at = (s: number) => `2026-08-01T09:00:${String(s).padStart(2, '0')}.000Z`;

/** The skill every `skillLoad` fixture loads, however its agent records it. */
export const SKILL = 'now';
/** The subagent every `subagentSpawn` fixture spawns, however its agent records it. */
export const AGENT = 'scout';

export interface SignalFixtures {
  /** A session with ONE failed tool call (a format without the signal records it its own way). */
  toolError: () => Promise<CanonicalRow[]>;
  /** A session with ONE load of `SKILL`. */
  skillLoad: () => Promise<CanonicalRow[]>;
  /** How the agent records a skill load: a call of its own, a read of the skill's SKILL.md, or not at all. */
  skillLoadShape: 'native-call' | 'file-read' | 'none';
  /** A session with ONE spawn of `AGENT` (or what the agent does instead of a spawn). */
  subagentSpawn: () => Promise<CanonicalRow[]>;
}

/** The connector's source dir, as the sandbox (or the test) set it. */
export function sourceDir(envVar: string): string {
  const dir = process.env[envVar];
  if (!dir) throw new Error(`${envVar} is not set: is sandbox-env.ts in setupFiles?`);
  return dir;
}
