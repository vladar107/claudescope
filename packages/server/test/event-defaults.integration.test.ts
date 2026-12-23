import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventExpressions } from '../src/connectors/canonical.js';
import type { AgentConnector } from '../src/connectors/types.js';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-defaults-'));
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const { canonicalProjectionSql, eventsSelectList } = await import('../src/connectors/canonical.js');
const { buildCostExpr, syncPricingTable } = await import('../src/data/indexing/cost-sql.js');
const { loadFile } = await import('../src/data/indexing/load-file.js');
const { loadPricing } = await import('../src/data/pricing/rates.js');
const { closeConnection, getConnection, queryRows } = await import('../src/db/duckdb.js');

type Row = Record<string, unknown>;

// The only columns of `events` that are NOT NULL, so every other one can be left out.
const REQUIRED = { file_path: 'x', session_id: 's', type: 'user' };

async function readEvents(): Promise<Row[]> {
  return queryRows(await getConnection(), 'SELECT * EXCLUDE (doc_id) FROM events');
}

async function indexed(projection: string): Promise<Row[]> {
  const conn = await getConnection();
  const pricing = loadPricing();
  await syncPricingTable(conn, pricing);
  const connector = { eventsProjectionSql: () => projection, auxProjections: () => ({}) } as unknown as AgentConnector;
  const file = { path: REQUIRED.file_path, mtimeMs: 0, size: 0, machineId: 'local' };
  await loadFile(conn, connector, file, buildCostExpr(pricing), 'local', false);
  return readEvents();
}

let declared: Row[];

beforeAll(async () => {
  const conn = await getConnection();
  // DuckDB itself fills this row, so it holds the defaults the table declares.
  await conn.run(`INSERT INTO events (file_path, session_id, type) VALUES ('x', 's', 'user')`);
  declared = await readEvents();
  await conn.run('DELETE FROM events');
});
afterAll(async () => {
  await closeConnection();
  rmSync(work, { recursive: true, force: true });
});

describe('a column left out by a connector is stored as its declared default, or NULL without one', () => {
  it('has both kinds of column to check', () => {
    expect(declared).toMatchObject([{ ...REQUIRED, input_tokens: 0, usage_only: false, skill_names: '', provider: null }]);
  });

  it('when the projection has no expression for it', async () => {
    const only = { file_path: "'x'", session_id: "'s'", type: "'user'" } as EventExpressions;
    expect(await indexed(`SELECT ${eventsSelectList(only)}`)).toEqual(declared);
  });

  it('when the canonical cache row does not have it', async () => {
    const cache = join(work, 'cache.ndjson');
    writeFileSync(cache, jsonl([REQUIRED]));
    expect(await indexed(canonicalProjectionSql(cache))).toEqual(declared);
  });
});
