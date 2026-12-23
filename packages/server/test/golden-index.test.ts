import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxUser, writeWorld } from './golden-fixtures/index.js';
import { expectGolden, readTable, type Row } from './golden.js';

sandboxUser();

const { reindex, getDataVersion } = await import('../src/data/indexing/index.js');
const { closeConnection, getConnection, queryRows } = await import('../src/db/duckdb.js');
const { SCHEMA_DDL, SCHEMA_VERSION } = await import('../src/db/schema.js');

const TABLES: Record<string, { sql: string; orderBy: string }> = {
  events: { sql: 'SELECT * FROM events', orderBy: 'session_id, ts NULLS FIRST, uuid, file_path' },
  sessions: { sql: 'SELECT * FROM sessions', orderBy: 'id' },
  titles: { sql: 'SELECT * FROM titles', orderBy: 'session_id' },
  pr_links: { sql: 'SELECT * FROM pr_links', orderBy: 'session_id' },
  compactions: { sql: 'SELECT * FROM compactions', orderBy: 'session_id, ts, uuid' },
  file_edits: { sql: 'SELECT * FROM file_edits', orderBy: 'session_id, ts, uuid, tool_use_id, file_path' },
  files: { sql: 'SELECT * EXCLUDE (indexed_at) FROM files', orderBy: 'connector_id, session_id, path' },
  machines: { sql: 'SELECT * FROM machines', orderBy: 'id' },
  shadowed_sessions: { sql: 'SELECT * FROM shadowed_sessions', orderBy: 'session_id, file_path' },
};

const dump = async (): Promise<Record<string, Row[]>> => {
  const out: Record<string, Row[]> = {};
  for (const [name, { sql, orderBy }] of Object.entries(TABLES)) out[name] = await readTable(sql, orderBy);
  return out;
};

// doc_id hashes the temporary path; its formula has its own test below.
const stable = (table: string, row: Row): Row => (table === 'events' ? { ...row, doc_id: '<hash(file_path, uuid)>' } : row);

let first: Record<string, Row[]>;

beforeAll(async () => {
  writeWorld();
  await reindex();
  first = await dump();
});
afterAll(() => closeConnection());

describe('index contents after a full pass over every agent', () => {
  it.each(Object.keys(TABLES))('%s', async (table) => {
    expect(first[table]!.length).toBeGreaterThan(0);
    await expectGolden(`index/${table}`, first[table]!.map((r) => stable(table, r)));
  });

  it('keys the full-text documents by path and uuid', async () => {
    const [row] = await queryRows(
      await getConnection(),
      `SELECT count(*) FILTER (WHERE doc_id IS DISTINCT FROM hash(file_path, uuid)) AS wrong,
              count(*) - count(DISTINCT doc_id) AS repeated FROM events`,
    );
    expect(row).toEqual({ wrong: 0, repeated: 0 });
  });

  it('leaves every table as it was on a second, idle pass', async () => {
    const version = getDataVersion();
    await reindex();
    expect(await dump()).toEqual(first);
    expect(getDataVersion()).toBe(version);
  });
});

describe('index schema', () => {
  // The app discards and rebuilds every user's index when this value changes, even for a comment
  // in the DDL, so a refactoring must keep it. For an intended schema change, or a SCHEMA_VERSION
  // bump, paste the new hash from the failure.
  it('keeps the version and the DDL text byte for byte', () => {
    const text = `v${SCHEMA_VERSION}\n${SCHEMA_DDL.join('\n')}`;
    expect(createHash('sha256').update(text).digest('hex')).toBe('6e245d7148977f4a027a612d8b5a2e5694b9beda46ff8b092807afcff530ddec');
  });
});
