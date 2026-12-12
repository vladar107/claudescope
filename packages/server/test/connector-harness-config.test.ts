/**
 * Fitness functions for the two connector contracts insights depend on.
 *
 * `harnessConfig()` is where a recommendation tells the user to make a change,
 * so a path built from `homedir()` instead of the agent's configured home, or
 * an absolute "project" path, sends them to the wrong file. Every connector
 * must name at least one instructions file, global paths must resolve under
 * the configured (here: sandboxed) home, and project paths must be
 * repo-relative.
 *
 * `MCP_INVOCATION_SIGNAL` and `REFUSAL_SIGNAL` must agree with their hooks:
 * a declared connector without `mcpToolPrefix` would report every server
 * unused, one without `refusalKindSql` would count refusals as plain
 * failures, and an undeclared one with either hook would be ignored silently.
 */

import { describe, expect, it } from 'vitest';
import { dirname, isAbsolute, relative } from 'node:path';
import { connectors } from '../src/connectors/registry.js';
import {
  connectorsWithMcpInvocationSignal,
  connectorsWithoutMcpInvocationSignal,
  connectorsWithoutRefusalSignal,
  connectorsWithRefusalSignal,
  hasMcpInvocationSignal,
  hasRefusalSignal,
} from '../src/data/agent-capabilities.js';

const sandboxHome = dirname(dirname(process.env.CLAUDE_PROJECTS_DIR!));
const underHome = (path: string): boolean => {
  const rel = relative(sandboxHome, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

describe('harnessConfig()', () => {
  it.each(connectors.map((c) => [c.id, c] as const))('%s names documented, correctly scoped paths', (_id, c) => {
    const targets = c.harnessConfig();
    expect(targets.some((t) => t.kind === 'instructions' && t.scope === 'global')).toBe(true);
    for (const t of targets) {
      if (t.scope === 'global') {
        expect(isAbsolute(t.path), t.path).toBe(true);
        expect(underHome(t.path), t.path).toBe(true);
      } else {
        expect(isAbsolute(t.path) || t.path.startsWith('~'), t.path).toBe(false);
      }
    }
  });
});

describe('MCP invocation signal', () => {
  it('classifies every registered connector exactly once', () => {
    const withSignal = connectorsWithMcpInvocationSignal();
    const withoutSignal = connectorsWithoutMcpInvocationSignal();
    expect([...withSignal, ...withoutSignal].sort()).toEqual(connectors.map((c) => c.id).sort());
    expect(withSignal.filter((id) => withoutSignal.includes(id))).toEqual([]);
  });

  it.each(connectors.map((c) => [c.id, c] as const))('%s implements mcpToolPrefix exactly when declared', (id, c) => {
    expect(Boolean(c.mcpToolPrefix && c.mcpServers)).toBe(hasMcpInvocationSignal(id));
  });
});

describe('refusal signal', () => {
  it('classifies every registered connector exactly once', () => {
    const withSignal = connectorsWithRefusalSignal();
    const withoutSignal = connectorsWithoutRefusalSignal();
    expect([...withSignal, ...withoutSignal].sort()).toEqual(connectors.map((c) => c.id).sort());
    expect(withSignal.filter((id) => withoutSignal.includes(id))).toEqual([]);
  });

  it.each(connectors.map((c) => [c.id, c] as const))('%s implements refusalKindSql exactly when declared', (id, c) => {
    expect(Boolean(c.refusalKindSql)).toBe(hasRefusalSignal(id));
  });
});
