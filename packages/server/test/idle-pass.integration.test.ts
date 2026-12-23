import { afterAll, beforeAll, expect, it } from 'vitest';
import { sandboxUser, writeWorld } from './golden-fixtures/index.js';

sandboxUser();

const { reindex, getDataVersion } = await import('../src/data/indexing/index.js');
const { closeConnection, getConnection, queryRows } = await import('../src/db/duckdb.js');

type Tables = Record<string, Record<string, unknown>[]>;

async function dump(): Promise<Tables> {
  const conn = await getConnection();
  const names = await queryRows(conn, `SELECT table_name FROM duckdb_tables() WHERE schema_name = 'main' AND database_name = current_database() ORDER BY table_name`);
  const out: Tables = {};
  for (const { table_name: name } of names) out[String(name)] = await queryRows(conn, `SELECT * FROM "${String(name)}" ORDER BY ALL`);
  return out;
}

beforeAll(async () => {
  writeWorld();
  await reindex();
});
afterAll(() => closeConnection());

it('leaves every table and the data version as they were on a second pass over unchanged agents', async () => {
  const before = await dump();
  for (const name of ['events', 'sessions', 'titles', 'pr_links', 'compactions', 'file_edits', 'files', 'machines', 'shadowed_sessions']) {
    expect(before[name]?.length, name).toBeGreaterThan(0);
  }
  const version = getDataVersion();
  expect((await reindex()).reindexed).toBe(0);
  expect(await dump()).toEqual(before);
  expect(getDataVersion()).toBe(version);
});
