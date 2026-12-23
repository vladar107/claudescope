import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_FIXTURES, sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { byText, columnsOf, expectGolden, normaliseText, readTable, type Row } from './golden.js';

sandboxUser();

const { connectors } = await import('../src/connectors/registry.js');
const { closeConnection, getConnection, queryRows } = await import('../src/db/duckdb.js');

// The loader computes these; every other column of `events` comes from the projection.
const LOADER_COLUMNS = ['cost_usd', 'usage_canonical', 'doc_id'];

const defaults = new Map<string, string | null>();

beforeAll(async () => {
  writeAgents();
  const rows = await queryRows(
    await getConnection(),
    `SELECT column_name, column_default FROM duckdb_columns() WHERE table_name = 'events'`,
  );
  for (const r of rows) defaults.set(String(r.column_name), r.column_default === null ? null : String(r.column_default));
});
afterAll(() => closeConnection());

/** Adds the columns a projection leaves to their default, so omitting one is not a change. */
async function completeProjection(sql: string): Promise<string> {
  const present = new Set(await columnsOf(sql));
  const missing = [...defaults.keys()].filter((c) => !present.has(c) && !LOADER_COLUMNS.includes(c));
  return `SELECT *${missing.map((c) => `, ${defaults.get(c) ?? 'NULL'} AS ${c}`).join('')} FROM (${sql})`;
}

describe('canonical rows every connector delivers to the index', () => {
  it('has a fixture for every registered connector', () => {
    expect(Object.keys(AGENT_FIXTURES).sort()).toEqual(connectors.map((c) => c.id).sort());
  });

  it.each(connectors.map((c) => c.id))('%s', async (id) => {
    const connector = connectors.find((c) => c.id === id)!;
    const paths = connector.roots().flatMap((root) => connector.discover(root).map((f) => f.path));
    paths.sort((a, b) => byText(normaliseText(a), normaliseText(b)));
    expect(paths.length).toBeGreaterThan(0);
    const files: Row[] = [];
    for (const path of paths) {
      await connector.prepare?.(path);
      const aux = connector.auxProjections(path);
      files.push({
        file: path,
        events: await readTable(await completeProjection(connector.eventsProjectionSql(path)), 'ts NULLS FIRST, uuid'),
        titles: aux.titles ? await readTable(aux.titles, '1') : null,
        prLinks: aux.prLinks ? await readTable(aux.prLinks, '1') : null,
        compactions: aux.compactions ? await readTable(aux.compactions, 'ts, uuid') : null,
      });
    }
    await expectGolden(`connectors/${id}`, files);
  });
});
