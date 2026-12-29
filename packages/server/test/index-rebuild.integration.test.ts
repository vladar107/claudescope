import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { DuckDBConnection } from '@duckdb/node-api';
import { jsonl } from './helpers.js';
import { bumpMtime } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-rebuild-'));
const projectsDir = join(work, 'projects');
const pricingPath = join(work, 'pricing.json');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.PRICING_PATH = pricingPath;
process.env.FETCHED_PRICING_PATH = join(work, 'pricing.fetched.json');
process.env.PRICING_REFRESH_INTERVAL_MS = '0';

const RATES_V1 = {
  schemaVersion: 4,
  models: { 'claude-opus-4-8': { input: 10, output: 20, cacheWrite: 0, cacheRead: 0 } },
  default: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
};
const RATES_V2 = {
  schemaVersion: 4,
  models: { 'claude-opus-4-8': { input: 100, output: 200, cacheWrite: 0, cacheRead: 0 } },
  default: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
};
const COST_V1 = 0.02;
const COST_V2 = 0.2;

const writePricing = (config: unknown): void => {
  writeFileSync(pricingPath, `${JSON.stringify(config, null, 2)}\n`);
  bumpMtime(pricingPath);
};

function writeFixtures(): void {
  const proj = join(projectsDir, 'enc-rebuild');
  mkdirSync(proj, { recursive: true });
  const base = { cwd: '/tmp/rebuildproj', gitBranch: 'main', version: '2.1.0' };
  writeFileSync(
    join(proj, 'sessX.jsonl'),
    jsonl([
      { ...base, sessionId: 'sessX', type: 'user', uuid: 'x-u1', parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'rebuild me' } },
      { ...base, sessionId: 'sessX', type: 'assistant', uuid: 'x-a1', parentUuid: 'x-u1', timestamp: '2026-01-01T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'rebuilt' }], usage: { input_tokens: 1000, output_tokens: 500 } } },
    ]),
  );
  writeFileSync(
    join(proj, 'sessY.jsonl'),
    jsonl([
      { ...base, sessionId: 'sessY', type: 'user', uuid: 'y-u1', parentUuid: null, timestamp: '2026-01-02T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'second session' } },
      { ...base, sessionId: 'sessY', type: 'assistant', uuid: 'y-a1', parentUuid: 'y-u1', timestamp: '2026-01-02T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100, output_tokens: 50 } } },
    ]),
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;
let data: typeof import('../src/data/indexing/index.js');

beforeAll(async () => {
  writeFixtures();
  writePricing(RATES_V1);

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  data = await import('../src/data/indexing/index.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));

  app = Fastify();
  await registerRoutes(app);
  await data.reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ method: 'GET', url });
const sessionIds = async (): Promise<string[]> =>
  ((await get('/api/sessions')).json() as { id: string }[]).map((s) => s.id).sort();
const costOf = async (id: string): Promise<number> => {
  const sessions = (await get('/api/sessions')).json() as { id: string; totalCostUsd: number }[];
  return sessions.find((s) => s.id === id)!.totalCostUsd;
};

describe('rebuildIndex()', () => {
  it('discards and rebuilds to the same sessions, flipping ready and advancing dataVersion', async () => {
    const before = (await get('/api/health')).json();
    expect(before.ready).toBe(true);
    const idsBefore = await sessionIds();
    expect(idsBefore).toEqual(['sessX', 'sessY']);

    const p = data.rebuildIndex();
    expect(data.isRebuildInFlight()).toBe(true);
    expect(data.isIndexReady()).toBe(false);

    const res = await p;
    expect(res.reindexed).toBeGreaterThan(0);
    expect(data.isRebuildInFlight()).toBe(false);

    const after = (await get('/api/health')).json();
    expect(after.ready).toBe(true);
    expect(after.dataVersion).not.toBe(before.dataVersion);
    expect(await sessionIds()).toEqual(idsBefore);
  });

  it('re-prices history at the current rates on rebuild, but NOT on an incremental pass', async () => {
    expect(await costOf('sessX')).toBeCloseTo(COST_V1, 6);

    writePricing(RATES_V2);

    const re = await app.inject({ method: 'POST', url: '/api/reindex' });
    expect(re.statusCode).toBe(200);
    expect(re.json().reindexed).toBe(0);
    expect(await costOf('sessX')).toBeCloseTo(COST_V1, 6);

    await data.rebuildIndex();
    expect(await costOf('sessX')).toBeCloseTo(COST_V2, 6);
  });

  it('coalesces a reindex() called while the rebuild is in flight', async () => {
    const p = data.rebuildIndex();
    const r = data.reindex();
    const [rebuildRes, reindexRes] = await Promise.all([p, r]);
    expect(reindexRes).toBe(rebuildRes);
    expect(data.isIndexReady()).toBe(true);
  });
});

describe('POST /api/index/rebuild', () => {
  it('409s while a rebuild is in flight, 202s otherwise, and recovers to ready', async () => {
    const p = data.rebuildIndex();
    const conflict = await app.inject({ method: 'POST', url: '/api/index/rebuild' });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ error: expect.stringContaining('progress') });
    await p;

    const accepted = await app.inject({ method: 'POST', url: '/api/index/rebuild' });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json()).toEqual({ started: true });

    await vi.waitFor(
      () => {
        expect(data.isRebuildInFlight()).toBe(false);
        expect(data.isReindexInFlight()).toBe(false);
      },
      { timeout: 25_000, interval: 50 },
    );
    expect((await get('/api/health')).json().ready).toBe(true);
    expect(await sessionIds()).toEqual(['sessX', 'sessY']);
  });
});

describe('the table of model rates', () => {
  const ratesOf = (input: number) => ({ 'claude-opus-4-8': { input, output: 0, cacheWrite: 0, cacheRead: 0 } });
  const isRatesWrite = (sql: string): boolean => /^\s*(DROP|CREATE|INSERT|DELETE|UPDATE)\b[^(]*\bpricing_rates\b/.test(sql);
  const put = (id: string): void => {
    const message = { role: 'assistant', id: `msg-${id}`, model: 'claude-opus-4-8', content: [{ type: 'text', text: id }], usage: { input_tokens: 1000, output_tokens: 0 } };
    writeFileSync(
      join(projectsDir, 'enc-rebuild', `${id}.jsonl`),
      jsonl([{ sessionId: id, cwd: '/tmp/rebuildproj', type: 'assistant', uuid: `${id}-1`, parentUuid: null, timestamp: '2026-01-03T10:00:00.000Z', isSidechain: false, message }]),
    );
  };

  it('is written again only when the rates change, and new fetched rates price the next file', async () => {
    writePricing({ ...RATES_V1, models: ratesOf(10) });
    put('rates-1');
    await data.reindex();

    const run = vi.spyOn(DuckDBConnection.prototype, 'run');
    try {
      put('rates-2');
      expect(await data.reindex()).toMatchObject({ reindexed: 1, failed: 0 });
      expect(run.mock.calls.map(([sql]) => sql).filter(isRatesWrite)).toEqual([]);

      const fetched = process.env.FETCHED_PRICING_PATH!;
      writeFileSync(fetched, JSON.stringify({ fetchedAt: '2026-01-03T10:00:00.000Z', models: ratesOf(30) }));
      put('rates-3');
      expect(await data.reindex()).toMatchObject({ reindexed: 1, failed: 0 });
      expect(run.mock.calls.map(([sql]) => sql).filter(isRatesWrite)).not.toEqual([]);
      rmSync(fetched);
    } finally {
      run.mockRestore();
    }
    expect([await costOf('rates-1'), await costOf('rates-2'), await costOf('rates-3')]).toEqual([0.01, 0.01, 0.03]);
  });

  it('is written by the next pass when a write stopped halfway', async () => {
    writePricing({ ...RATES_V1, models: ratesOf(50) });
    put('half-1');
    const realRun = DuckDBConnection.prototype.run;
    let failures = 0;
    const run = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, sql, ...rest) {
      if (failures === 0 && /^\s*INSERT INTO pricing_rates\b/.test(sql)) {
        failures += 1;
        return Promise.reject(new Error('injected write failure'));
      }
      return realRun.call(this, sql, ...rest);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await data.reindex()).toMatchObject({ reindexed: 0, failed: 1 });
    } finally {
      run.mockRestore();
      warn.mockRestore();
    }
    expect(failures).toBe(1);

    data.expireFailedLoadBackoffForTests();
    put('half-2');
    expect(await data.reindex()).toMatchObject({ reindexed: 2, failed: 0 });
    expect([await costOf('half-1'), await costOf('half-2')]).toEqual([0.05, 0.05]);
  });
});
