import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RawEvent } from '@claudescope/shared';
import { AGENT_FIXTURES, sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { readTable } from './golden.js';

sandboxUser();
const { connectors } = await import('../src/connectors/registry.js');
const { closeConnection } = await import('../src/db/duckdb.js');

const ids = connectors.map((c) => c.id);
// Junie and FreeHand record no link between a session and one it starts.
const WITHOUT_RUNS = ['junie', 'freehand'];

beforeAll(() => writeAgents());
afterAll(() => closeConnection());

const strangersIn = (events: RawEvent[], indexed: string[]): RawEvent[] =>
  events.filter((e) => 'sessionId' in e && !indexed.includes(e.sessionId!));

// The indexer compares them to tell which session a file holds after its load failed.
describe('the session id of the events that loadSession returns', () => {
  it('has a fixture for every registered connector', () => {
    expect(Object.keys(AGENT_FIXTURES).sort()).toEqual([...ids].sort());
  });

  it.each(ids)('is the one that the index stores for the file (%s)', async (id) => {
    const connector = connectors.find((c) => c.id === id)!;
    const filesOf = new Map<string, string[]>();
    let compared = 0;
    for (const { path } of connector.roots().flatMap((root) => connector.discover(root))) {
      await connector.prepare?.(path);
      const stored = await readTable(`SELECT DISTINCT session_id FROM (${connector.eventsProjectionSql(path)})`, '1');
      const indexed = stored.map((r) => String(r.session_id));
      if (indexed.length === 0) continue;
      filesOf.set(indexed[0]!, [...(filesOf.get(indexed[0]!) ?? []), path]);
      const { mainEvents, subagents } = await connector.loadSession(indexed[0]!, [path]);
      const events = [mainEvents, ...subagents.map((s) => s.events)].flat();
      compared += events.length;
      expect([path, strangersIn(events, indexed)]).toEqual([path, []]);
    }
    expect(compared).toBeGreaterThan(0);

    let runs = 0;
    for (const [sessionId, paths] of filesOf) {
      for (const run of (await connector.loadSession(sessionId, paths)).subagents) {
        runs += 1;
        expect([run.agentId, strangersIn(run.events, [sessionId])]).toEqual([run.agentId, []]);
      }
    }
    expect(runs > 0).toBe(!WITHOUT_RUNS.includes(id));
  });
});
