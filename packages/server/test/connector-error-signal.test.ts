import { beforeAll, describe, expect, it } from 'vitest';
import type { CanonicalRow } from '../src/connectors/canonical.js';
import { connectors } from '../src/connectors/registry.js';
import {
  connectorsWithoutToolErrorSignal,
  connectorsWithToolErrorSignal,
  hasToolErrorSignal,
} from '../src/data/agents/capabilities.js';
import { SIGNAL_FIXTURES } from './connector-fixtures/index.js';

const registryIds = connectors.map((c) => c.id);
const withSignal = connectorsWithToolErrorSignal();
const withoutSignal = connectorsWithoutToolErrorSignal();
const rowsByConnector = new Map<string, CanonicalRow[]>();

beforeAll(async () => {
  for (const [id, fixtures] of Object.entries(SIGNAL_FIXTURES)) {
    rowsByConnector.set(id, await fixtures.toolError());
  }
});

describe('tool-error signal declaration', () => {
  it('classifies every registered connector exactly once', () => {
    expect([...withSignal, ...withoutSignal].sort()).toEqual([...registryIds].sort());
    for (const id of withSignal) expect(hasToolErrorSignal(id)).toBe(true);
    for (const id of withoutSignal) expect(hasToolErrorSignal(id)).toBe(false);
  });

  it('declares a signal for Claude Code, whose column is derived in SQL', () => {
    expect(hasToolErrorSignal('claude-code')).toBe(true);
    expect(Object.keys(SIGNAL_FIXTURES)).not.toContain('claude-code');
  });

  it('covers every TypeScript normalizer with a fixture', () => {
    const normalizerIds = registryIds.filter((id) => id !== 'claude-code');
    expect(Object.keys(SIGNAL_FIXTURES).sort()).toEqual([...normalizerIds].sort());
  });
});

describe('connectors that declare a tool-error signal', () => {
  it.each(withSignal.filter((id) => id in SIGNAL_FIXTURES))('counts a failed tool call (%s)', (id) => {
    expect(hasToolErrorSignal(id)).toBe(true);
    const rows = rowsByConnector.get(id)!;
    expect(rows.length).toBeGreaterThan(0);
    const failed = rows.filter((r) => (r.tool_error_count ?? 0) >= 1);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.every((r) => r.tool_error_text !== null && r.tool_error_text !== '')).toBe(true);
  });
});

describe('connectors whose format records no tool-error signal', () => {
  it.each(withoutSignal)('leaves every row NULL (%s)', (id) => {
    expect(hasToolErrorSignal(id)).toBe(false);
    const rows = rowsByConnector.get(id)!;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.tool_error_count === null)).toBe(true);
    expect(rows.every((r) => r.tool_error_text === null)).toBe(true);
  });
});
