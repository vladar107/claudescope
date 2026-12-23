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

const sortCsv = (v: unknown): unknown => (typeof v === 'string' ? v.split(',').sort().join(',') : v);

function stable(table: string, row: Row): Row {
  // doc_id hashes the temporary path; its formula has its own test below.
  if (table === 'events') return { ...row, doc_id: '<hash(file_path, uuid)>' };
  // Both lists come from list_distinct, which promises no order.
  if (table === 'sessions') return { ...row, models: sortCsv(row.models), providers: sortCsv(row.providers) };
  return row;
}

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

// Where the app keeps some of several rows, a tie would let DuckDB choose which, and no sorting of
// the answer can undo that. Each query lists the ties of one such place.
const AMBIGUOUS_PICKS: Record<string, string> = {
  'the project and session of a file': `
    SELECT file_path FROM events GROUP BY file_path HAVING count(DISTINCT cwd) > 1 OR count(DISTINCT session_id) > 1`,
  'the agent of a session': `
    SELECT session_id FROM files GROUP BY session_id HAVING count(DISTINCT connector_id) > 1`,
  'the branch of a session': `
    SELECT session_id FROM (
      SELECT session_id, git_branch, rank() OVER (PARTITION BY session_id ORDER BY ts DESC NULLS LAST) AS r
      FROM events WHERE git_branch IS NOT NULL
    ) WHERE r = 1 GROUP BY session_id HAVING count(DISTINCT git_branch) > 1`,
  'the first prompt of a session': `
    SELECT session_id FROM (
      SELECT session_id, input_tokens + cache_read_tokens + cache_write_tokens AS tokens, model,
             rank() OVER (PARTITION BY session_id ORDER BY ts) AS r
      FROM events
      WHERE type = 'assistant' AND NOT is_sidechain AND usage_canonical
        AND input_tokens + cache_read_tokens + cache_write_tokens > 0
    ) WHERE r = 1 GROUP BY session_id HAVING count(DISTINCT (tokens, model)) > 1`,
  'the biggest session, and the most expensive ones in the insights': `
    SELECT round(total_cost_usd, 9) AS cost FROM sessions WHERE total_cost_usd > 0 GROUP BY cost HAVING count(*) > 1`,
  'the most compacted sessions': `
    SELECT connector_id, compaction_count FROM sessions
    WHERE compaction_count > 0 AND connector_id = 'claude-code' GROUP BY ALL HAVING count(*) > 1`,
  'the sessions with the fullest context': `
    SELECT context_tokens FROM sessions
    WHERE context_tokens > 100000 AND connector_id = 'claude-code' GROUP BY ALL HAVING count(*) > 1`,
  'the latest failures, refusals and interrupts': `
    SELECT ts FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE s.connector_id = 'claude-code' AND e.forked_from_session_id IS NULL
      AND (e.tool_error_count > 0 OR e.text_content LIKE '[Request interrupted%')
    GROUP BY ts HAVING count(*) > 1`,
};

describe('fixtures leave no tie in', () => {
  it.each(Object.entries(AMBIGUOUS_PICKS))('%s', async (_name, sql) => {
    expect(await queryRows(await getConnection(), sql)).toEqual([]);
  });

  it('the projects a digest keeps', async () => {
    const rows = await queryRows(await getConnection(), 'SELECT DISTINCT project_cwd FROM sessions');
    expect(rows.length, 'the digest shows five projects, so a sixth could tie at the cut').toBeLessThanOrEqual(5);
  });
});

describe('index schema', () => {
  // The app discards and rebuilds every user's index when this value changes, even for a comment
  // in the DDL, so a refactoring must keep it. For an intended schema change, or a SCHEMA_VERSION
  // bump, paste the new hash from the failure.
  it('keeps the version and the DDL text byte for byte', () => {
    const text = `v${SCHEMA_VERSION}\n${SCHEMA_DDL.join('\n')}`;
    expect(createHash('sha256').update(text).digest('hex')).toBe('b7f6c1be46c0f1bfabe3a32817e757e6006e33b23d7b553afcbd96a17f2fdabe');
  });
});
