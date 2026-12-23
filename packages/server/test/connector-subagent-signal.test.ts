import { beforeAll, describe, expect, it } from 'vitest';
import type { CanonicalRow } from '../src/connectors/canonical.js';
import { connectors } from '../src/connectors/registry.js';
import {
  connectorsWithoutSubagentInvocationSignal,
  connectorsWithSubagentInvocationSignal,
  hasSubagentInvocationSignal,
} from '../src/data/agents/capabilities.js';
import { antigravitySubagentSession } from './connector-fixtures/antigravity.js';
import { AGENT, SIGNAL_FIXTURES } from './connector-fixtures/index.js';
import { opencodeSubagentSession } from './connector-fixtures/opencode.js';
import { piSubagentSession } from './connector-fixtures/pi.js';

const registryIds = connectors.map((c) => c.id);
const withSignal = connectorsWithSubagentInvocationSignal();
const withoutSignal = connectorsWithoutSubagentInvocationSignal();
const rowsByConnector = new Map<string, CanonicalRow[]>();

beforeAll(async () => {
  for (const [id, fixtures] of Object.entries(SIGNAL_FIXTURES)) {
    rowsByConnector.set(id, await fixtures.subagentSpawn());
  }
});

describe('subagent-invocation signal declaration', () => {
  it('classifies every registered connector exactly once', () => {
    expect([...withSignal, ...withoutSignal].sort()).toEqual([...registryIds].sort());
    expect(withSignal.filter((id) => withoutSignal.includes(id))).toEqual([]);
    for (const id of withSignal) expect(hasSubagentInvocationSignal(id)).toBe(true);
    for (const id of withoutSignal) expect(hasSubagentInvocationSignal(id)).toBe(false);
  });

  it('declares a signal for Claude Code, whose column is derived in SQL', () => {
    expect(hasSubagentInvocationSignal('claude-code')).toBe(true);
  });
});

describe('connectors that declare a subagent-invocation signal', () => {
  it('names the spawned agent on exactly one row of each one-spawn fixture', () => {
    const declared = Object.keys(SIGNAL_FIXTURES).filter((id) => withSignal.includes(id));
    expect(declared.length).toBeGreaterThan(0);
    for (const id of declared) {
      const named = rowsByConnector.get(id)!.filter((r) => r.subagent_names !== '');
      expect(named.map((r) => r.subagent_names), id).toEqual([AGENT]);
      expect(named[0]!.tool_names.split(','), id).toContain('Task');
    }
  });

  it('counts each task of a pi batch call — tasks[] and chain[] alike, no dedupe', async () => {
    const rows = await piSubagentSession('pi-sub-batch', [
      { tasks: [{ agent: AGENT, task: 'North passage.' }, { agent: 'planner', task: 'Plan.' }, { agent: AGENT, task: 'South passage.' }] },
      { chain: [{ agent: 'reviewer', task: 'Review the map.' }] },
    ]);
    const named = rows.filter((r) => r.subagent_names !== '');
    expect(named.map((r) => r.subagent_names)).toEqual([`${AGENT},planner,${AGENT},reviewer`]);
    expect(named[0]!.tool_names).toBe('subagent,subagent');
  });

  it('reads the agent from newer opencode `agent` input, falling back to subagent_type', async () => {
    const rows = await opencodeSubagentSession('ses_sub2', { agent: AGENT });
    expect(rows.filter((r) => r.subagent_names !== '').map((r) => r.subagent_names)).toEqual([AGENT]);
  });

  it('names every entry of an Antigravity invoke_subagent fan-out', async () => {
    const rows = await antigravitySubagentSession('88888888-8888-8888-8888-888888888888', [AGENT, 'research']);
    expect(rows.filter((r) => r.subagent_names !== '').map((r) => r.subagent_names)).toEqual([`${AGENT},research`]);
  });

  it('names each flat-args Antigravity invoke_subagent call (the CLI shape)', async () => {
    const rows = await antigravitySubagentSession('99999999-9999-9999-9999-999999999999', [AGENT, 'research'], true);
    expect(rows.filter((r) => r.subagent_names !== '').map((r) => r.subagent_names)).toEqual([`${AGENT},research`]);
  });
});

describe('connectors whose format records no subagent invocation', () => {
  it('leave subagent_names empty on every row', () => {
    expect(withoutSignal).toContain('junie');
    for (const id of withoutSignal) {
      expect(hasSubagentInvocationSignal(id)).toBe(false);
      const rows = rowsByConnector.get(id)!;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.subagent_names === '')).toBe(true);
    }
  });
});
