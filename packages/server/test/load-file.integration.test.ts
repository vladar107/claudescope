import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBConnection } from '@duckdb/node-api';
import type { AgentConnector } from '../src/connectors/types.js';
import { jsonl, sleep, ts } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-loadfile-'));
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const PRICING = {
  schemaVersion: 4,
  models: { 'claude-opus-4-8': { input: 10, output: 20, cacheWrite: 0, cacheRead: 0 } },
  families: {},
  providers: {},
  default: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
};

const reply = (session: string, n: number) => ({
  sessionId: session, cwd: '/tmp/projLoad', isSidechain: false, type: 'assistant', uuid: `${session}-a${n}`,
  parentUuid: null, timestamp: ts(n),
  message: { role: 'assistant', id: `${session}-m${n}`, model: 'claude-opus-4-8', content: [{ type: 'text', text: `reply ${n}` }], usage: { input_tokens: 1_000_000, output_tokens: 0 } },
});
const extras = (session: string) => [
  { type: 'ai-title', sessionId: session, aiTitle: `Title ${session}` },
  { type: 'pr-link', sessionId: session, prNumber: 7, prRepository: 'o/r', prUrl: 'https://example.com/o/r/pull/7' },
  { type: 'system', subtype: 'compact_boundary', uuid: `${session}-c1`, sessionId: session, timestamp: ts(9), compactMetadata: { trigger: 'auto', preTokens: 9, postTokens: 1 } },
];

let db: typeof import('../src/db/duckdb.js');
let conn: DuckDBConnection;
let claudeCode: AgentConnector;
let costExpr: string;
let loadFile: typeof import('../src/data/indexing/load-file.js').loadFile;

const load = (path: string, connector = claudeCode, cost = costExpr) =>
  loadFile(conn, connector, { path, mtimeMs: 1, size: 1, machineId: 'local' } as Parameters<typeof loadFile>[2], cost, 'local', false);

const indexedRows = async (session: string) => ({
  events: await db.queryRows(conn, `SELECT uuid, cost_usd FROM events WHERE session_id = '${session}' ORDER BY uuid`),
  titles: await db.queryRows(conn, `SELECT title FROM titles WHERE session_id = '${session}'`),
  prLinks: await db.queryRows(conn, `SELECT pr_number FROM pr_links WHERE session_id = '${session}'`),
  compactions: await db.queryRows(conn, `SELECT uuid FROM compactions WHERE session_id = '${session}'`),
});

const tablesOutsideStage = async () =>
  (await db.queryRows(conn, `SELECT DISTINCT database_name || '.' || table_name AS t FROM duckdb_tables() WHERE database_name <> '${db.STAGE_DB}' ORDER BY t`)).map((r) => r.t);

beforeAll(async () => {
  mkdirSync(join(work, 'home'), { recursive: true });
  db = await import('../src/db/duckdb.js');
  ({ loadFile } = await import('../src/data/indexing/load-file.js'));
  ({ claudeCodeConnector: claudeCode } = await import('../src/connectors/claude-code/claude-code.js'));
  const { buildCostExpr, syncPricingTable } = await import('../src/data/indexing/cost-sql.js');
  conn = await db.getConnection();
  await syncPricingTable(conn, PRICING as Parameters<typeof syncPricingTable>[1]);
  costExpr = buildCostExpr(PRICING as Parameters<typeof buildCostExpr>[0]);
});

afterAll(async () => {
  await db?.closeConnection();
  rmSync(work, { recursive: true, force: true });
});

describe('loadFile', () => {
  it.skipIf(process.platform === 'win32')('leaves the shared connection free while a transcript is being read', async () => {
    const pipe = join(work, 'sessPipe.jsonl');
    execFileSync('mkfifo', [pipe]);
    const loading = load(pipe, { ...claudeCode, auxProjections: () => ({}) });
    // Opening a pipe for writing resolves once DuckDB has opened it, and its read then waits for our data.
    const writer = await open(pipe, 'w');
    let answer: unknown;
    try {
      answer = await Promise.race([
        db.queryRows(conn, "SELECT count(*) AS n FROM events WHERE session_id = 'sessPipe'"),
        sleep(5_000).then(() => 'blocked by the load'),
      ]);
    } finally {
      await writer.write(jsonl([reply('sessPipe', 1)]));
      await writer.close();
    }
    await loading;
    expect(answer).toEqual([{ n: 0 }]);
    expect((await indexedRows('sessPipe')).events).toEqual([{ uuid: 'sessPipe-a1', cost_usd: 10 }]);
  });

  it('projects the transcript once, writes only the stage database on the loader connection, and writes the index on the shared connection only', async () => {
    const file = join(work, 'sessOrder.jsonl');
    writeFileSync(file, jsonl([reply('sessOrder', 1), ...extras('sessOrder')]));
    const tables = await tablesOutsideStage();
    const loader = await db.getLoaderConnection();
    const run = vi.spyOn(DuckDBConnection.prototype, 'run');
    let statements: { sql: string; onLoader: boolean }[];
    try {
      await load(file);
      statements = run.mock.calls.map(([sql], i) => ({ sql: String(sql).trim(), onLoader: run.mock.contexts[i] === loader }));
    } finally {
      run.mockRestore();
    }

    const projection = claudeCode.eventsProjectionSql(file).trim();
    const reading = statements.filter((s) => s.sql.includes(projection));
    expect(reading).toHaveLength(1);
    expect(reading[0]!.onLoader).toBe(true);

    const written = statements
      .filter((s) => s.onLoader)
      .map((s) => /^(?:CREATE (?:OR REPLACE )?(?:TEMP )?TABLE|DROP TABLE(?: IF EXISTS)?|INSERT (?:OR REPLACE )?INTO|DELETE FROM|UPDATE)\s+(\S+)/.exec(s.sql)?.[1]);
    expect(written.length).toBeGreaterThan(0);
    expect(written.filter((t) => !t?.startsWith(`${db.STAGE_DB}.`))).toEqual([]);

    expect(await tablesOutsideStage()).toEqual(tables);
    expect(await db.queryRows(conn, `SELECT path FROM duckdb_databases() WHERE database_name = '${db.STAGE_DB}'`)).toEqual([{ path: null }]);
    expect(await indexedRows('sessOrder')).toEqual({
      events: [{ uuid: 'sessOrder-a1', cost_usd: 10 }],
      titles: [{ title: 'Title sessOrder' }],
      prLinks: [{ pr_number: 7 }],
      compactions: [{ uuid: 'sessOrder-c1' }],
    });
  });

  it('keeps every indexed row when pricing or a later staging step fails, and loads the file once it works again', async () => {
    const file = join(work, 'sessFail.jsonl');
    writeFileSync(file, jsonl([reply('sessFail', 1), ...extras('sessFail')]));
    await load(file);
    const before = await indexedRows('sessFail');
    expect(before.events).toHaveLength(1);
    appendFileSync(file, jsonl([reply('sessFail', 2)]));

    await expect(load(file, claudeCode, "error('bad rate')")).rejects.toThrow('bad rate');
    expect(await indexedRows('sessFail')).toEqual(before);

    const badCompactions: AgentConnector = {
      ...claudeCode,
      auxProjections: (p) => ({ ...claudeCode.auxProjections(p), compactions: "SELECT error('bad compactions')" }),
    };
    await expect(load(file, badCompactions)).rejects.toThrow('bad compactions');
    expect(await indexedRows('sessFail')).toEqual(before);

    await load(file);
    expect((await indexedRows('sessFail')).events).toHaveLength(2);
  });

  it('loads a transcript full of screenshots without copying them for every indexed column', async () => {
    const file = join(work, 'sessShots.jsonl');
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0K'.repeat(64 * 1024) } };
    const row = (n: number, type: string, content: unknown[]) => ({
      sessionId: 'sessShots', cwd: '/tmp/projLoad', isSidechain: false, type, uuid: `shot-${String(n).padStart(3, '0')}`,
      parentUuid: null, timestamp: ts(1), message: { role: type, content },
    });
    const turns = Array.from({ length: 40 }, (_, i) => [
      row(3 * i, 'user', [{ type: 'text', text: `before ${i}` }, image, { type: 'text', text: `after ${i}` }]),
      row(3 * i + 1, 'assistant', [{ type: 'text', text: `look ${i}` }, { type: 'tool_use', id: `t${i}`, name: 'Screenshot', input: {} }]),
      row(3 * i + 2, 'user', [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: true, content: [image, { type: 'text', text: `failed ${i}` }] }]),
    ]).flat();
    writeFileSync(file, jsonl(turns));

    // Without the images this load needs about 1 GB, mostly DuckDB's fixed read buffers; with them, more than 3 GB.
    await conn.run("SET memory_limit = '2GB'");
    await conn.run('SET threads = 2');
    await conn.run("SET max_temp_directory_size = '0KB'");
    try {
      await load(file);
    } finally {
      for (const setting of ['memory_limit', 'threads', 'max_temp_directory_size']) await conn.run(`RESET ${setting}`);
    }

    const rows = await db.queryRows(
      conn,
      "SELECT text_content, tool_names, tool_error_count, tool_error_text FROM events WHERE session_id = 'sessShots' ORDER BY uuid",
    );
    expect(rows).toEqual(
      Array.from({ length: 40 }, (_, i) => [
        { text_content: `before ${i} after ${i}`, tool_names: '', tool_error_count: 0, tool_error_text: null },
        { text_content: `look ${i}`, tool_names: 'Screenshot', tool_error_count: 0, tool_error_text: null },
        { text_content: '', tool_names: '', tool_error_count: 1, tool_error_text: `failed ${i}` },
      ]).flat(),
    );
  });

  it('indexes text that only looks like image data unchanged', async () => {
    const file = join(work, 'sessQuoted.jsonl');
    const quoted = `see {"type":"base64","data":"${'A'.repeat(1_200)}"} here`;
    const row = (uuid: string, content: unknown) => ({
      sessionId: 'sessQuoted', cwd: '/tmp/projLoad', isSidechain: false, type: 'user', uuid,
      parentUuid: null, timestamp: ts(1), message: { role: 'user', content },
    });
    writeFileSync(
      file,
      jsonl([
        row('q1', quoted),
        row('q2', [{ type: 'text', text: quoted }]),
        row('q3', [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: quoted }]),
        row('q4', [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: [{ type: 'text', text: quoted }] }]),
      ]),
    );
    await load(file);
    const rows = await db.queryRows(
      conn,
      "SELECT uuid, text_content, tool_error_text FROM events WHERE session_id = 'sessQuoted' ORDER BY uuid",
    );
    expect(rows).toEqual([
      { uuid: 'q1', text_content: quoted, tool_error_text: null },
      { uuid: 'q2', text_content: quoted, tool_error_text: null },
      { uuid: 'q3', text_content: '', tool_error_text: quoted },
      { uuid: 'q4', text_content: '', tool_error_text: quoted },
    ]);
  });
});
