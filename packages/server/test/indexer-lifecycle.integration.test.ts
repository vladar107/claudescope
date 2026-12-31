import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { bootApp, idle, scanAll, type App } from './index-upgrade-fixture.js';
import { jsonl, until } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-lifecycle-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.REINDEX_INTERVAL_MS = '0';

function writeSessionFixture(): void {
  const proj = join(projectsDir, 'enc-lc');
  mkdirSync(proj, { recursive: true });
  const base = { sessionId: 'sess-lc1', cwd: '/tmp/lcproj', gitBranch: 'main', version: '2.1.0' };
  writeFileSync(
    join(proj, 'sess-lc1.jsonl'),
    jsonl([
      { ...base, type: 'user', uuid: 'lc-u1', parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'hello lifecycle' } },
      { ...base, type: 'assistant', uuid: 'lc-a1', parentUuid: 'lc-u1', timestamp: '2026-01-01T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 10, output_tokens: 5 } } },
    ]),
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;
let reindex: () => Promise<{ reindexed: number; durationMs: number }>;
let isReindexInFlight: () => boolean;
let lifecycle: typeof import('../src/indexer-lifecycle.js');

beforeAll(async () => {
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  ({ reindex, isReindexInFlight } = await import('../src/data/indexing/index.js'));
  lifecycle = await import('../src/indexer-lifecycle.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  lifecycle?.resetIndexerLifecycle();
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ method: 'GET', url });
const post = (url: string) => app.inject({ method: 'POST', url });

describe('POST /api/indexer/{stop,start,restart}', () => {
  it('stop pauses: IndexerStatus and health both report paused', async () => {
    const res = await post('/api/indexer/stop');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      state: 'paused',
      paused: true,
      intervalMs: 0,
      rebuilding: false,
    });

    const health = (await get('/api/health')).json();
    expect(health.indexer).toEqual({ state: 'paused', paused: true, intervalMs: 0 });
  });

  it('start resumes, runs an immediate fresh pass, and reports watching', async () => {
    const passBefore = lifecycle.getIndexerStatus().lastPass;

    const res = await post('/api/indexer/start');
    expect(res.statusCode).toBe(200);
    const status = res.json();
    expect(status).toMatchObject({ state: 'watching', paused: false, rebuilding: false });
    expect(typeof status.lastPassAt).toBe('string');
    expect(status.lastPass).toMatchObject({ reindexed: expect.any(Number) });

    expect(lifecycle.getIndexerStatus().lastPass).not.toBe(passBefore);
    expect((await get('/api/health')).json().indexer.state).toBe('watching');
  });

  it('restart clears pause and runs a fresh pass', async () => {
    await post('/api/indexer/stop');
    const passBefore = lifecycle.getIndexerStatus().lastPass;

    const res = await post('/api/indexer/restart');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: 'watching', paused: false });
    expect(lifecycle.getIndexerStatus().lastPass).not.toBe(passBefore);
  });
});

describe('requestPass coalescing guarantee', () => {
  it('drains an in-flight pass, then runs one MORE pass (never just joins)', async () => {
    const p1 = reindex();
    expect(isReindexInFlight()).toBe(true);

    writeSessionFixture();
    const rp = lifecycle.requestPass();

    const [r1, r2] = await Promise.all([p1, rp]);
    expect(r2).not.toBe(r1);

    const sessions = (await get('/api/sessions')).json() as { id: string }[];
    expect(sessions.map((s) => s.id)).toContain('sess-lc1');
  });

  it('two concurrent requestPass calls both resolve (second drains the first)', async () => {
    const [a, b] = await Promise.all([lifecycle.requestPass(), lifecycle.requestPass()]);
    expect(a).toMatchObject({ reindexed: expect.any(Number) });
    expect(b).toMatchObject({ reindexed: expect.any(Number) });
    expect(b).not.toBe(a);
    expect(isReindexInFlight()).toBe(false);
  });
});

describe('rearmTimer with interval 0', () => {
  it('is a no-op (auto-reindex disabled): no timer, no throw, status intact', async () => {
    expect(() => lifecycle.rearmTimer()).not.toThrow();
    const status = lifecycle.getIndexerStatus();
    expect(status).toMatchObject({ state: 'watching', paused: false, intervalMs: 0 });
    expect((await get('/api/health')).json().indexer.intervalMs).toBe(0);
  });
});

describe('the log line of a pass', () => {
  interface Line { level: string; msg: string; fields: Record<string, unknown> }
  const logs = join(work, 'logs');
  const file = (id: string): string => join(logs, 'projects', 'enc-log', `${id}.jsonl`);
  const prompt = (id: string, uuid: string): string =>
    jsonl([{ sessionId: id, cwd: '/tmp/logproj', type: 'user', uuid, parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: `text ${uuid}` } }]);

  const broken = new Set<string>();
  let lines: Line[] = [];
  const at = (level: string) => (fields: Record<string, unknown>, msg: string) => void lines.push({ level, msg, fields });
  const logger = { info: at('info'), warn: at('warn'), error: at('error') } as unknown as FastifyBaseLogger;
  let indexer: App;

  async function start(): Promise<void> {
    indexer = await bootApp(10_000, (connectors) => {
      for (const c of connectors) {
        const project = c.eventsProjectionSql.bind(c);
        c.eventsProjectionSql = (path, source) => {
          if (broken.has(path)) throw new Error('broken transcript');
          return project(path, source);
        };
      }
    });
    indexer.lifecycle.startIndexer(logger);
    await idle(indexer);
  }
  async function linesOf(act: () => Promise<unknown>): Promise<Line[]> {
    lines = [];
    await act();
    await idle(indexer);
    return lines;
  }
  const done = (fields: object) => ({ level: 'info', msg: 'refresh done', fields: expect.objectContaining(fields) });

  beforeAll(async () => {
    process.env.CLAUDE_PROJECTS_DIR = join(logs, 'projects');
    process.env.CLAUDESCOPE_HOME = join(logs, 'home');
    process.env.DUCKDB_PATH = join(logs, 'index.duckdb');
    mkdirSync(join(logs, 'projects', 'enc-log'), { recursive: true });
    for (const id of ['log-a', 'log-b']) writeFileSync(file(id), prompt(id, `${id}-1`));
    lines = [];
    await start();
  });
  afterAll(async () => {
    process.env.REINDEX_INTERVAL_MS = '0';
    indexer?.lifecycle.resetIndexerLifecycle();
    await indexer?.close();
    vi.restoreAllMocks();
  });

  it('comes with the first build and the scan that follows it, and not from an idle pass', async () => {
    expect(lines).toEqual([
      done({ reindexed: 2, failed: 0, removed: 0, sessions: null }),
      { level: 'info', msg: 'initial index build complete', fields: expect.objectContaining({ reindexed: 2, failed: 0 }) },
      done({ reindexed: 0, failed: 0, removed: 0, sessions: 0 }),
    ]);
    expect(Object.keys(lines[2]!.fields.phasesMs as object)).toEqual(['scan', 'secrets']);
    expect(await linesOf(() => indexer.reindex())).toEqual([]);
  });

  it('appears once when many timer ticks wait for the same pass', async () => {
    const got = await linesOf(async () => {
      appendFileSync(file('log-a'), prompt('log-a', 'log-a-2'));
      process.env.REINDEX_INTERVAL_MS = '2';
      indexer.lifecycle.rearmTimer();
      await until(() => lines.length > 0);
      process.env.REINDEX_INTERVAL_MS = '0';
      indexer.lifecycle.rearmTimer();
    });
    expect(got).toEqual([done({ reindexed: 1, failed: 0, removed: 0, sessions: 1 })]);
    expect(Object.keys(got[0]!.fields.phasesMs as object)).toEqual(['scan', 'load', 'usage', 'edits', 'sessions', 'search', 'finish']);
    for (const field of ['durationMs', 'cpuMs', 'loadAvg', 'indexMb']) expect(got[0]!.fields[field]).toEqual(expect.any(Number));
  });

  it('covers passes that no timer started: a direct call, a removed file and a rebuild', async () => {
    writeFileSync(file('log-c'), prompt('log-c', 'log-c-1'));
    expect(await linesOf(() => Promise.all([indexer.reindex(), indexer.reindex()]))).toEqual([done({ reindexed: 1, removed: 0, sessions: 1 })]);
    rmSync(file('log-c'));
    expect(await linesOf(() => indexer.reindex())).toEqual([done({ reindexed: 0, removed: 1, sessions: null })]);
    expect(await linesOf(() => indexer.rebuildIndex())).toEqual([done({ reindexed: 2, removed: 0, sessions: null })]);
  });

  it('names only the phases that ran when a pass links projects again', async () => {
    await scanAll(indexer);
    const got = await linesOf(() => indexer.requestRelink());
    expect(got).toEqual([done({ reindexed: 0, removed: 0, sessions: null })]);
    expect(Object.keys(got[0]!.fields.phasesMs as object)).toEqual(['scan', 'sessions']);
  });

  it('is a warning when a file failed, and is not repeated while the file waits for its retry', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    broken.add(file('log-b'));
    appendFileSync(file('log-b'), prompt('log-b', 'log-b-2'));
    expect(await linesOf(() => indexer.reindex())).toEqual([
      { level: 'warn', msg: 'refresh could not load some files — the index is stale for them', fields: expect.objectContaining({ reindexed: 0, failed: 1 }) },
    ]);
    expect(await linesOf(() => indexer.reindex())).toEqual([]);
    broken.clear();
    indexer.expireFailedLoadBackoffForTests();
    await indexer.reindex();
  });

  it('comes from the first pass of a process that found no change', async () => {
    indexer.lifecycle.resetIndexerLifecycle();
    await indexer.close();
    lines = [];
    await start();
    expect(lines.map((l) => l.msg)).toEqual(['refresh done', 'initial index build complete']);
    expect(lines[0]).toEqual(done({ reindexed: 0, failed: 0, removed: 0, sessions: 0 }));
  });
});
