import { afterAll, beforeAll, expect, it } from 'vitest';
import { join } from 'node:path';
import { githubToken } from '../../shared/test/fake-secrets.js';
import { sandboxUser, writeWorld } from './golden-fixtures/index.js';
import { envDir, putLines } from './golden-fixtures/shared.js';
import { scanAll } from './index-upgrade-fixture.js';

sandboxUser();

const { reindex, getDataVersion, hasUnscannedFiles } = await import('../src/data/indexing/index.js');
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
  putLines(join(envDir('CLAUDE_PROJECTS_DIR'), 'enc-leak', 'leak.jsonl'), [
    { type: 'user', uuid: 'leak-1', parentUuid: null, sessionId: 'leak', timestamp: '2026-07-01T10:00:00.000Z', cwd: '/tmp/leak', isSidechain: false, message: { role: 'user', content: githubToken() } },
  ]);
  await reindex();
  await scanAll({ hasUnscannedFiles, reindex });
});
afterAll(() => closeConnection());

it('leaves every table and the data version as they were on another pass over unchanged agents', async () => {
  const before = await dump();
  for (const name of ['events', 'sessions', 'titles', 'pr_links', 'compactions', 'file_edits', 'files', 'machines', 'shadowed_sessions', 'secret_findings', 'secret_scans']) {
    expect(before[name]?.length, name).toBeGreaterThan(0);
  }
  const version = getDataVersion();
  expect((await reindex()).reindexed).toBe(0);
  expect(await dump()).toEqual(before);
  expect(getDataVersion()).toBe(version);
});
