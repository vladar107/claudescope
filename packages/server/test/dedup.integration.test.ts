import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { DuckDBConnection } from '@duckdb/node-api';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-dedup-'));
const projectsDir = join(work, 'projects');
const dbPath = join(work, 'index.duckdb');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = dbPath;
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const MODEL = 'claude-opus-4-8';
const RATE = { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 };
const costOf = (u: { input: number; output: number; cacheRead: number; cacheWrite: number }): number =>
  (u.input * RATE.input + u.output * RATE.output + u.cacheWrite * RATE.cacheWrite + u.cacheRead * RATE.cacheRead) /
  1_000_000;

const CWD = '/tmp/dedup';

function asst(opts: {
  uuid: string;
  parentUuid: string | null;
  sessionId: string;
  timestamp: string;
  messageId?: string;
  forkedFrom?: { sessionId: string; messageUuid: string };
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
}): Record<string, unknown> {
  const line: Record<string, unknown> = {
    type: 'assistant',
    uuid: opts.uuid,
    parentUuid: opts.parentUuid,
    sessionId: opts.sessionId,
    timestamp: opts.timestamp,
    cwd: CWD,
    isSidechain: false,
    requestId: `req_${opts.uuid}`,
    message: {
      ...(opts.messageId ? { id: opts.messageId } : {}),
      role: 'assistant',
      model: MODEL,
      content: [{ type: 'text', text: `reply ${opts.uuid}` }],
      usage: {
        input_tokens: opts.usage.input,
        output_tokens: opts.usage.output,
        cache_read_input_tokens: opts.usage.cacheRead,
        cache_creation_input_tokens: opts.usage.cacheWrite,
      },
    },
  };
  if (opts.forkedFrom) line.forkedFrom = opts.forkedFrom;
  return line;
}

const user = (uuid: string, parentUuid: string | null, sessionId: string, ts: string, text: string) => ({
  type: 'user',
  uuid,
  parentUuid,
  sessionId,
  timestamp: ts,
  cwd: CWD,
  isSidechain: false,
  message: { role: 'user', content: text },
});

const CALLS = {
  split: { input: 10, output: 50, cacheRead: 100, cacheWrite: 5 },
  o2: { input: 20, output: 30, cacheRead: 0, cacheWrite: 0 },
  f1: { input: 40, output: 60, cacheRead: 200, cacheWrite: 0 },
  l1: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0 },
  nul: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
} as const;

function writeFixtures(): void {
  const proj = join(projectsDir, 'enc-dedup');
  mkdirSync(proj, { recursive: true });

  writeFileSync(
    join(proj, 'sessO.jsonl'),
    jsonl([
      { type: 'ai-title', sessionId: 'sessO', aiTitle: 'Session O' },
      user('o-u1', null, 'sessO', '2026-01-01T10:00:00.000Z', 'hello from O'),
      asst({ uuid: 'o-a1', parentUuid: 'o-u1', sessionId: 'sessO', timestamp: '2026-01-01T10:00:01.000Z', messageId: 'msg_split', usage: { ...CALLS.split, output: 1 } }),
      asst({ uuid: 'o-a2', parentUuid: 'o-u1', sessionId: 'sessO', timestamp: '2026-01-01T10:00:01.300Z', messageId: 'msg_split', usage: CALLS.split }),
      asst({ uuid: 'o-a3', parentUuid: 'o-u1', sessionId: 'sessO', timestamp: '2026-01-01T10:00:01.600Z', messageId: 'msg_split', usage: CALLS.split }),
      asst({ uuid: 'o-a4', parentUuid: 'o-a3', sessionId: 'sessO', timestamp: '2026-01-01T10:00:05.000Z', messageId: 'msg_o2', usage: CALLS.o2 }),
      asst({ uuid: 'o-a5', parentUuid: 'o-a4', sessionId: 'sessO', timestamp: '2026-01-01T10:00:08.000Z', usage: CALLS.nul }),
    ]),
  );

  const ffrom = { sessionId: 'sessO', messageUuid: 'o-a3' };
  writeFileSync(
    join(proj, 'sessF.jsonl'),
    jsonl([
      { type: 'ai-title', sessionId: 'sessF', aiTitle: 'Session F' },
      { ...user('o-u1', null, 'sessF', '2026-01-01T10:00:00.000Z', 'hello from O'), forkedFrom: ffrom },
      asst({ uuid: 'o-a1', parentUuid: 'o-u1', sessionId: 'sessF', timestamp: '2026-01-01T10:00:01.000Z', messageId: 'msg_split', forkedFrom: ffrom, usage: { ...CALLS.split, output: 1 } }),
      asst({ uuid: 'o-a2', parentUuid: 'o-u1', sessionId: 'sessF', timestamp: '2026-01-01T10:00:01.300Z', messageId: 'msg_split', forkedFrom: ffrom, usage: CALLS.split }),
      asst({ uuid: 'o-a3', parentUuid: 'o-u1', sessionId: 'sessF', timestamp: '2026-01-01T10:00:01.600Z', messageId: 'msg_split', forkedFrom: ffrom, usage: CALLS.split }),
      asst({ uuid: 'o-a4', parentUuid: 'o-a3', sessionId: 'sessF', timestamp: '2026-01-01T10:00:05.000Z', messageId: 'msg_o2', forkedFrom: ffrom, usage: CALLS.o2 }),
      user('f-u1', 'o-a4', 'sessF', '2026-01-01T11:00:00.000Z', 'new turn in F'),
      asst({ uuid: 'f-a1', parentUuid: 'f-u1', sessionId: 'sessF', timestamp: '2026-01-01T11:00:05.000Z', messageId: 'msg_f1', usage: CALLS.f1 }),
    ]),
  );

  writeFileSync(
    join(proj, 'sessL.jsonl'),
    jsonl([
      { type: 'ai-title', sessionId: 'sessL', aiTitle: 'Session L' },
      user('l-u1', null, 'sessL', '2026-01-01T12:00:00.000Z', 'hello from L'),
      asst({ uuid: 'o-a4', parentUuid: 'l-u1', sessionId: 'sessL', timestamp: '2026-01-01T10:00:05.000Z', messageId: 'msg_o2', usage: CALLS.o2 }),
      asst({ uuid: 'l-a1', parentUuid: 'o-a4', sessionId: 'sessL', timestamp: '2026-01-01T12:00:05.000Z', messageId: 'msg_l1', usage: CALLS.l1 }),
    ]),
  );
}

const GRAND = {
  input: CALLS.split.input + CALLS.o2.input + CALLS.f1.input + CALLS.l1.input + CALLS.nul.input,
  output: CALLS.split.output + CALLS.o2.output + CALLS.f1.output + CALLS.l1.output + CALLS.nul.output,
  cacheRead: CALLS.split.cacheRead + CALLS.o2.cacheRead + CALLS.f1.cacheRead + CALLS.l1.cacheRead + CALLS.nul.cacheRead,
  cacheWrite: CALLS.split.cacheWrite + CALLS.o2.cacheWrite + CALLS.f1.cacheWrite + CALLS.l1.cacheWrite + CALLS.nul.cacheWrite,
};
const GRAND_TOTAL_TOKENS = GRAND.input + GRAND.output + GRAND.cacheRead + GRAND.cacheWrite;
const GRAND_COST =
  costOf(CALLS.split) + costOf(CALLS.o2) + costOf(CALLS.f1) + costOf(CALLS.l1) + costOf(CALLS.nul);

let app: FastifyInstance;
let conn: DuckDBConnection;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  writeFixtures();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  const { getConnection } = await import('../src/db/duckdb.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
  conn = await getConnection();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = async (url: string) => app.inject({ method: 'GET', url });

async function sessionTokens(id: string): Promise<{
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  cost: number;
}> {
  const { queryRows } = await import('../src/db/duckdb.js');
  const rows = await queryRows(
    conn,
    `SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, total_cost_usd
     FROM sessions WHERE id = '${id}'`,
  );
  const r = rows[0]!;
  return {
    input: Number(r.input_tokens),
    output: Number(r.output_tokens),
    cacheRead: Number(r.cache_read_tokens),
    cacheWrite: Number(r.cache_write_tokens),
    total: Number(r.total_tokens),
    cost: Number(r.total_cost_usd),
  };
}

describe('multi-block split + fork dedup — per-session token attribution', () => {
  it('session O: split counted once at max output; NULL-id row always counted', async () => {
    const t = await sessionTokens('sessO');
    expect(t.input).toBe(CALLS.split.input + CALLS.nul.input);
    expect(t.output).toBe(CALLS.split.output + CALLS.nul.output);
    expect(t.cacheRead).toBe(CALLS.split.cacheRead + CALLS.nul.cacheRead);
    expect(t.cacheWrite).toBe(CALLS.split.cacheWrite + CALLS.nul.cacheWrite);
    expect(t.total).toBe(11 + 52 + 100 + 5);
    expect(t.cost).toBeCloseTo(costOf(CALLS.split) + costOf(CALLS.nul), 12);
  });

  it('session F: marked-fork copies lose; only the new call counts', async () => {
    const t = await sessionTokens('sessF');
    expect(t.input).toBe(CALLS.f1.input);
    expect(t.output).toBe(CALLS.f1.output);
    expect(t.cacheRead).toBe(CALLS.f1.cacheRead);
    expect(t.cacheWrite).toBe(CALLS.f1.cacheWrite);
    expect(t.total).toBe(40 + 60 + 200 + 0);
    expect(t.cost).toBeCloseTo(costOf(CALLS.f1), 12);
  });

  it('session L: deterministic file_path tiebreak claims the shared msg_o2', async () => {
    const t = await sessionTokens('sessL');
    expect(t.input).toBe(CALLS.o2.input + CALLS.l1.input);
    expect(t.output).toBe(CALLS.o2.output + CALLS.l1.output);
    expect(t.cacheRead).toBe(CALLS.o2.cacheRead + CALLS.l1.cacheRead);
    expect(t.cacheWrite).toBe(CALLS.o2.cacheWrite + CALLS.l1.cacheWrite);
    expect(t.total).toBe(25 + 37 + 0 + 0);
    expect(t.cost).toBeCloseTo(costOf(CALLS.o2) + costOf(CALLS.l1), 12);
  });

  it('grand total across sessions is invariant: sum == deduped unique calls', async () => {
    const [o, f, l] = await Promise.all([
      sessionTokens('sessO'),
      sessionTokens('sessF'),
      sessionTokens('sessL'),
    ]);
    expect(o.input + f.input + l.input).toBe(GRAND.input);
    expect(o.output + f.output + l.output).toBe(GRAND.output);
    expect(o.cacheRead + f.cacheRead + l.cacheRead).toBe(GRAND.cacheRead);
    expect(o.cacheWrite + f.cacheWrite + l.cacheWrite).toBe(GRAND.cacheWrite);
    expect(o.total + f.total + l.total).toBe(GRAND_TOTAL_TOKENS);
    expect(o.cost + f.cost + l.cost).toBeCloseTo(GRAND_COST, 12);
  });
});

describe('GET /api/sessions — deduped totals surfaced through the API', () => {
  it('per-session totalTokens / totalCostUsd match the deduped values', async () => {
    const sessions = (await get('/api/sessions')).json();
    const byId = new Map(sessions.map((s: { id: string }) => [s.id, s]));

    const o = byId.get('sessO') as { totalTokens: number; totalCostUsd: number };
    const f = byId.get('sessF') as { totalTokens: number; totalCostUsd: number };
    const l = byId.get('sessL') as { totalTokens: number; totalCostUsd: number };

    expect(o.totalTokens).toBe(168);
    expect(f.totalTokens).toBe(300);
    expect(l.totalTokens).toBe(62);

    expect(o.totalCostUsd).toBeGreaterThan(0);
    expect(f.totalCostUsd).toBeGreaterThan(0);
    expect(l.totalCostUsd).toBeGreaterThan(0);
    expect(f.totalCostUsd).toBeCloseTo(costOf(CALLS.f1), 12);
    expect(f.totalCostUsd).toBeGreaterThan(o.totalCostUsd);
    expect(f.totalCostUsd).toBeGreaterThan(l.totalCostUsd);

    expect(o.totalCostUsd + f.totalCostUsd + l.totalCostUsd).toBeCloseTo(GRAND_COST, 12);
  });

  it('message_count still counts every row (not deduped)', async () => {
    const sessions = (await get('/api/sessions')).json();
    const o = sessions.find((s: { id: string }) => s.id === 'sessO');
    expect(o.messageCount).toBe(6);
    expect(o.messageCount).toBeGreaterThanOrEqual(5);
  });
});

describe('GET /api/analytics — deduped grand totals', () => {
  it('totals equal the deduped grand totals', async () => {
    const { totals } = (await get('/api/analytics')).json();
    expect(totals.inputTokens).toBe(GRAND.input);
    expect(totals.outputTokens).toBe(GRAND.output);
    expect(totals.cacheReadTokens).toBe(GRAND.cacheRead);
    expect(totals.cacheCreationTokens).toBe(GRAND.cacheWrite);
    expect(totals.totalTokens).toBe(GRAND_TOTAL_TOKENS);
    expect(totals.costUsd).toBeCloseTo(GRAND_COST, 12);
  });

  it('messageCount equals the unique billed calls + NULL-id assistant rows', async () => {
    const { totals } = (await get('/api/analytics')).json();
    expect(totals.messageCount).toBe(5);
  });
});
