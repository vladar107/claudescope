import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-progress-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.PARTIAL_REBUILD_MS = '0';

const READABLE_COUNT = 10;

const canMakeUnreadable =
  process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;

function writeFixtures(): void {
  const proj = join(projectsDir, 'enc-projP');
  mkdirSync(proj, { recursive: true });
  for (let i = 0; i < READABLE_COUNT; i++) {
    const sid = `sessP${i}`;
    const base = { sessionId: sid, cwd: '/tmp/projP', gitBranch: 'main', version: '2.1.0' };
    writeFileSync(
      join(proj, `${sid}.jsonl`),
      jsonl([
        { ...base, type: 'user', uuid: `p${i}-u1`, parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: `hello ${i}` } },
        { ...base, type: 'assistant', uuid: `p${i}-a1`, parentUuid: `p${i}-u1`, timestamp: '2026-01-01T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 10, output_tokens: 5 } } },
      ]),
    );
  }
  if (canMakeUnreadable) {
    const bad = join(proj, 'sessP-unreadable.jsonl');
    writeFileSync(bad, jsonl([{ type: 'user', sessionId: 'bad' }]));
    chmodSync(bad, 0o000);
  }
}

const expectedTotal = READABLE_COUNT + (canMakeUnreadable ? 1 : 0);

let app: FastifyInstance;
let reindex: typeof import('../src/data/indexing/index.js').reindex;
let getIndexProgress: typeof import('../src/data/indexing/index.js').getIndexProgress;
let getConnection: typeof import('../src/db/duckdb.js').getConnection;
let queryRows: typeof import('../src/db/duckdb.js').queryRows;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  writeFixtures();
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  ({ reindex, getIndexProgress } = await import('../src/data/indexing/index.js'));
  ({ getConnection, closeConnection, queryRows } = await import('../src/db/duckdb.js'));
  app = Fastify();
  await registerRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('first build', () => {
  it('exposes monotonic progress, counts skipped files, and grows sessions mid-pass', async () => {
    const conn = await getConnection();

    const samples: { processed: number; total: number }[] = [];
    const midPassSessionCounts: number[] = [];
    let resolved = false;
    const run = reindex().then((r) => {
      resolved = true;
      return r;
    });

    let turn = 0;
    while (!resolved) {
      const p = getIndexProgress();
      if (p) samples.push({ ...p });
      if (turn % 5 === 0) {
        const rows = await queryRows(conn, 'SELECT count(*) AS n FROM sessions');
        if (!resolved) midPassSessionCounts.push(Number(rows[0]?.n ?? 0));
      }
      turn += 1;
      await new Promise((r) => setImmediate(r));
    }
    const result = await run;

    expect(samples.length).toBeGreaterThan(0);
    expect(samples.every((s) => s.total === expectedTotal)).toBe(true);
    let prev = 0;
    for (const s of samples) {
      expect(s.processed).toBeGreaterThanOrEqual(prev);
      expect(s.processed).toBeLessThanOrEqual(s.total);
      prev = s.processed;
    }
    expect(samples.at(-1)?.processed).toBe(expectedTotal);
    expect(getIndexProgress()).toBeNull();
    expect(result.reindexed).toBe(READABLE_COUNT);

    expect(midPassSessionCounts.some((n) => n > 0)).toBe(true);

    const rows = await queryRows(conn, 'SELECT count(*) AS n FROM sessions');
    expect(Number(rows[0]?.n ?? 0)).toBe(READABLE_COUNT);
  });
});

async function samplePass(): Promise<{ seen: unknown[]; reindexed: number }> {
  let resolved = false;
  const run = reindex().then((r) => {
    resolved = true;
    return r;
  });
  const seen: unknown[] = [];
  while (!resolved) {
    const p = getIndexProgress();
    if (p) seen.push(p);
    await new Promise((r) => setImmediate(r));
  }
  const result = await run;
  return { seen, reindexed: result.reindexed };
}

describe('passes with nothing to load', () => {
  it('removal-only and no-change passes expose no progress; /api/health carries no indexing key', async () => {
    if (canMakeUnreadable) {
      rmSync(join(projectsDir, 'enc-projP', 'sessP-unreadable.jsonl'), { force: true });
      const removal = await samplePass();
      expect(removal.seen).toEqual([]);
      expect(removal.reindexed).toBe(0);
    }

    const idle = await samplePass();
    expect(idle.seen).toEqual([]);
    expect(idle.reindexed).toBe(0);

    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json).toMatchObject({ status: 'ok', ready: true });
    expect(json.indexing).toBeUndefined();
  });
});
