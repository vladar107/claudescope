import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import type { IndexingProgress } from '@claudescope/shared';
import type { AgentConnector } from '../src/connectors/types.js';
import { bootApp, idle, passEnds, reload, tick, type App } from './index-upgrade-fixture.js';
import { jsonl } from './helpers.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const root = mkdtempSync(join(tmpdir(), 'claudescope-reload-'));
const canMakeUnreadable = process.platform !== 'win32' && process.getuid?.() !== 0;

let work = '';
let worlds = 0;
const file = (name: string): string => join(work, 'projects', 'enc-proj', `${name}.jsonl`);

function put(path: string, rows: unknown[], mtime: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(rows));
  utimesSync(path, mtime, mtime);
}

const turn = (sessionId: string, uuid: string, text: string, extra: object = {}): object => ({
  sessionId, cwd: '/tmp/proj', isSidechain: false, type: 'assistant', uuid, parentUuid: null,
  timestamp: '2026-01-01T10:00:00.000Z',
  message: { role: 'assistant', id: `msg-${uuid}`, model: 'claude-opus-4-8', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } },
  ...extra,
});

function session(id: string, mtime: number, text = 'transcript text'): string {
  put(file(id), [turn(id, `${id}-1`, text), { type: 'ai-title', sessionId: id, aiTitle: `Title of ${id}` }], mtime);
  return file(id);
}

const text = async (id: string): Promise<unknown[]> =>
  (await app.rows(`SELECT text_content AS t FROM events WHERE session_id = '${id}' ORDER BY uuid`)).map((r) => r.t);
const outdated = async (): Promise<string[]> => (await app.outdated()).map((p) => basename(p, '.jsonl'));

let app: App;
type Patch = (connectors: readonly AgentConnector[]) => void;

const AGE = [
  `UPDATE events SET text_content = 'old rows'`,
  `UPDATE meta SET value = 'another-version' WHERE key = 'schema_signature'`,
];

// Builds the index, turns it into one of another version, and starts the app again.
async function upgrade(sliceMs = 0, changes: string[] = AGE): Promise<App> {
  app = await bootApp(0);
  await app.reindex();
  for (const sql of changes) await app.run(sql);
  return restart(sliceMs);
}

async function restart(sliceMs = 0, patch?: Patch): Promise<App> {
  await app.close();
  return (app = await bootApp(sliceMs, patch));
}

const warnings = () => vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).join('\n');
const logger = { info: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;

beforeEach(() => {
  work = join(root, `w${++worlds}`);
  process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
  process.env.CLAUDESCOPE_HOME = join(work, 'home');
  process.env.DUCKDB_PATH = join(work, 'index.duckdb');
  process.env.PI_SESSIONS_DIR = join(work, 'pi');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  app.lifecycle.stopIndexerTimer();
  await idle(app);
  await app.close();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('migrating an index of another version', () => {
  it.each([
    ['has no meta table', ['DROP TABLE meta']],
    ['holds a value the current column cannot take', [
      'ALTER TABLE files ALTER mtime_ms TYPE VARCHAR', `UPDATE files SET mtime_ms = 'yesterday'`, ...AGE,
    ]],
  ])('discards and rebuilds an index that %s', async (_, changes) => {
    session('a', 1000);
    await upgrade(0, changes);
    expect(await app.rows('SELECT * FROM events')).toEqual([]);
    expect(warnings()).toContain('discarding and rebuilding');
    expect((await app.reindex()).reindexed).toBe(1);
    expect(app.hasOutdatedFiles()).toBe(false);
    expect(await text('a')).toEqual(['transcript text']);
  });

  it('serves an index from before files had a machine without reading its transcripts first', async () => {
    session('a', 1000);
    session('b', 2000);
    await upgrade(0, ['ALTER TABLE files DROP COLUMN machine_id', 'ALTER TABLE sessions DROP COLUMN machine_id', ...AGE]);
    expect((await app.reindex()).reindexed).toBe(0);
    expect(app.isIndexReady()).toBe(true);
    expect(await outdated()).toEqual(['a', 'b']);
  });
});

describe('reading outdated files again', () => {
  it('adds the prompts typed while Claude worked to an index from before they were read', async () => {
    const queued = turn('a', 'q-1', '', { type: 'attachment', message: undefined, attachment: { type: 'queued_command', prompt: 'typed meanwhile' } });
    put(file('a'), [turn('a', 'a-1', 'working'), queued], 1000);
    const earlier: Patch = (connectors) => {
      const claude = connectors.find((c) => c.id === 'claude-code')!;
      const project = claude.eventsProjectionSql.bind(claude);
      claude.indexRevision = 1;
      claude.eventsProjectionSql = (path, source) => `SELECT * FROM (${project(path, source)}) WHERE uuid <> 'q-1'`;
    };
    app = await bootApp(0, earlier);
    await app.reindex();
    expect(await text('a')).toEqual(['working']);

    await restart();
    await app.reindex();
    await reload(app);
    expect(await text('a')).toEqual(['working', 'typed meanwhile']);
  });

  it('keeps the title and PR of a session that goes on while its subagent files are still outdated', async () => {
    const main = [
      turn('a', 'a-1', 'main'),
      { type: 'ai-title', sessionId: 'a', aiTitle: 'Stored title' },
      { type: 'pr-link', sessionId: 'a', prNumber: 7, prRepository: 'acme/app', prUrl: 'https://github.com/acme/app/pull/7', timestamp: '2026-01-01T10:00:09.000Z' },
    ];
    put(file('a'), main, 2000);
    put(join(work, 'projects', 'enc-proj', 'a', 'subagents', 'agent-x.jsonl'), [turn('a', 'x-1', 'sub', { isSidechain: true, agentId: 'x' })], 1000);
    await upgrade();
    put(file('a'), [...main, turn('a', 'a-2', 'more')], 3000);
    const stored = { title: 'Stored title', title_derived: false, pr_url: 'https://github.com/acme/app/pull/7' };
    await app.reindex();
    expect(await text('a')).toEqual(['main', 'more', 'old rows']);
    expect(await app.rows('SELECT title, title_derived, pr_url FROM sessions')).toEqual([stored]);
    await app.reindex();
    expect(await outdated()).toEqual([]);
    expect(await text('a')).toEqual(['main', 'more', 'sub']);
    expect(await app.rows('SELECT title, title_derived, pr_url FROM sessions')).toEqual([stored]);
  });

  it('loads new and changed files first, and only those in the first pass', async () => {
    for (const [i, id] of ['a', 'b', 'c'].entries()) session(id, 1000 + i);
    await upgrade();
    session('a', 5000, 'changed text');
    session('new', 500);

    expect((await app.reindex()).reindexed).toBe(2);
    expect(await text('a')).toEqual(['changed text']);
    expect(await outdated()).toEqual(['b', 'c']);
    expect(await text('b')).toEqual(['old rows']);

    session('later', 400);
    expect((await app.reindex()).reindexed).toBe(2);
    expect(await text('later')).toEqual(['transcript text']);
    expect(await outdated()).toHaveLength(1);
  });

  it('reports one continuing reload through /api/health', async () => {
    const ids = ['a', 'b', 'c'];
    for (const [i, id] of ids.entries()) session(id, 1000 + i);
    await upgrade();
    const fastify = Fastify();
    await (await import('../src/routes/index.js')).registerRoutes(fastify);
    await app.reindex();
    expect((await fastify.inject('/api/health')).json()).toMatchObject({ ready: true });

    const seen: IndexingProgress[] = [];
    while (app.hasOutdatedFiles()) {
      let done = false;
      const pass = app.reindex().finally(() => (done = true));
      for (; !done; await tick()) {
        const now = app.getIndexProgress();
        if (!now || now.processed === seen.at(-1)?.processed) continue;
        const { indexing } = (await fastify.inject('/api/health')).json();
        if (indexing) seen.push(indexing);
      }
      await pass;
    }
    expect(seen.every((p) => p.reload === true && p.total === ids.length)).toBe(true);
    const counts = seen.map((p) => p.processed);
    expect(counts).toEqual([...counts].sort((x, y) => x - y));
    expect(new Set(counts)).toEqual(new Set([0, 1, 2, 3]));

    session('a', 9000);
    let plain: IndexingProgress | null = null;
    let done = false;
    const pass = app.reindex().finally(() => (done = true));
    for (; !done; await tick()) plain = app.getIndexProgress() ?? plain;
    await pass;
    expect(plain).toEqual({ processed: expect.any(Number), total: 1 });
    await fastify.close();
  });

  it.each([['the same process', false], ['a restart', true]])(
    'is not lost when finalize fails, and goes on in %s',
    async (_, restarts) => {
      session('a', 1000);
      session('b', 2000);
      await upgrade();
      await app.reindex();
      app.failNextFinalizeForTests();
      await expect(app.reindex()).rejects.toThrow('injected finalize failure');
      expect(await outdated()).toEqual(['a', 'b']);

      if (restarts) await restart();
      for (let i = 0; i < 4; i++) await app.reindex();
      expect(await outdated()).toEqual([]);
      expect(app.hasOutdatedFiles()).toBe(false);
      expect([await text('a'), await text('b')]).toEqual([['transcript text'], ['transcript text']]);
    },
  );

  it('does not lose the session of an outdated file that also changed when finalize fails before a restart', async () => {
    session('a', 1000);
    await upgrade();
    await app.reindex();
    put(file('a'), [turn('a', 'a-1', 'one'), turn('a', 'a-2', 'two')], 3000);
    app.failNextFinalizeForTests();
    await expect(app.reindex()).rejects.toThrow('injected finalize failure');

    await restart();
    await app.reindex();
    await app.reindex();
    expect(await text('a')).toEqual(['one', 'two']);
    expect(await app.rows('SELECT id, message_count FROM sessions')).toEqual([{ id: 'a', message_count: 2 }]);
  });

  it.skipIf(!canMakeUnreadable)('keeps the rows of a file it cannot read, and tries it again after the backoff', async () => {
    const bad = session('bad', 2000);
    session('good', 1000);
    await upgrade();
    chmodSync(bad, 0o000);
    app.lifecycle.startIndexer(logger);
    await idle(app);
    expect(await outdated()).toEqual(['bad']);
    expect([await text('bad'), await text('good')]).toEqual([['old rows'], ['transcript text']]);

    chmodSync(bad, 0o644);
    expect((await app.reindex()).reindexed).toBe(0);
    app.expireFailedLoadBackoffForTests();
    expect((await app.reindex()).reindexed).toBe(1);
    expect(await outdated()).toEqual([]);
    expect(await text('bad')).toEqual(['transcript text']);
  });
});

describe('a session of several files', () => {
  const edit = (path: string): object => ({ type: 'tool_use', id: `call-${path}`, name: 'Edit', input: { file_path: `/tmp/proj/${path}`, old_string: 'one', new_string: 'one\ntwo' } });
  const claudeEdit = (uuid: string, extra: object = {}): object =>
    turn('claude', uuid, '', { message: { role: 'assistant', id: `msg-${uuid}`, model: 'claude-opus-4-8', content: [edit(`${uuid}.ts`)], usage: { input_tokens: 10, output_tokens: 5 } }, ...extra });
  const subagentFile = (id: string): string => join(work, 'projects', 'enc-proj', 'claude', 'subagents', `agent-${id}.jsonl`);

  function writeClaude(mainMtime: number): void {
    put(file('claude'), [claudeEdit('main'), { type: 'ai-title', sessionId: 'claude', aiTitle: 'Stored title' }], mainMtime);
    for (const [i, id] of ['x', 'y'].entries()) put(subagentFile(id), [claudeEdit(id, { isSidechain: true, agentId: id })], 2000 + i);
  }

  // pi records no message id, so its edits are told apart by row and call alone.
  function writePi(mainMtime: number): void {
    const main = join(work, 'pi', '--tmp-proj--', '2026-01-01T10-00-00-000Z_pi-main');
    const lines = (id: string, more: object[] = []): object[] => [
      { type: 'session', version: 3, id, timestamp: '2026-01-01T10:00:00.000Z', cwd: '/tmp/proj' },
      ...[
        { role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
          content: [{ type: 'toolCall', id: `e-${id}`, name: 'edit', arguments: { path: `/tmp/proj/${id}.ts`, edits: [{ oldText: 'x', newText: 'y\nz' }] } }] },
        { role: 'toolResult', toolCallId: `e-${id}`, toolName: 'edit', isError: false, content: [{ type: 'text', text: 'ok' }] },
        ...more,
      ].map((message, i) => ({ type: 'message', id: `m${i}`, parentId: null, timestamp: `2026-01-01T10:00:0${i + 1}.000Z`, message })),
    ];
    put(`${main}.jsonl`, lines('pi-main', [
      { role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex', content: [{ type: 'toolCall', id: 's1', name: 'subagent', arguments: { agent: 'scout', task: 'Look.' } }] },
      { role: 'toolResult', toolCallId: 's1', toolName: 'subagent', isError: false, content: [{ type: 'text', text: 'Seen.' }], details: { runId: 'r1', results: [{ agent: 'scout', task: 'Look.' }] } },
    ]), mainMtime);
    put(join(main, 'r1', 'run-0', 'session.jsonl'), lines('pi-child'), 2000);
  }

  // An earlier version of both connectors, which made every subagent file a session of its own.
  const earlier: Patch = (connectors) => {
    for (const c of connectors) {
      if (c.id !== 'pi' && c.id !== 'claude-code') continue;
      const project = c.eventsProjectionSql.bind(c);
      c.eventsProjectionSql = (path, source) => {
        const child = /subagents[\\/]agent-(\w+)\.jsonl$/.exec(path)?.[1] ?? (/run-0[\\/]session\.jsonl$/.test(path) ? 'pi-child' : null);
        return child === null ? project(path, source) : `SELECT * REPLACE ('own-${child}' AS session_id, FALSE AS is_sidechain) FROM (${project(path, source)})`;
      };
    }
  };
  const current: Patch = (connectors) => {
    for (const c of connectors) if (c.id === 'pi' || c.id === 'claude-code') c.indexRevision += 1;
  };
  const freshBuild = async (): Promise<Awaited<ReturnType<App['contents']>>> => {
    await app.close();
    app.discard();
    app = await bootApp(0, current);
    await app.reindex();
    return app.contents();
  };

  it.each([['newer', 3000], ['older', 1000]])(
    'ends as a fresh build when a new revision moves subagent files into it, with a main transcript %s than theirs',
    async (_, mainMtime) => {
      writeClaude(mainMtime);
      writePi(mainMtime);
      app = await bootApp(0, earlier);
      await app.reindex();
      expect(await app.rows(`SELECT DISTINCT session_id FROM file_edits WHERE session_id LIKE 'own-%' ORDER BY 1`)).toEqual(
        ['own-pi-child', 'own-x', 'own-y'].map((session_id) => ({ session_id })),
      );

      await restart(0, current);
      await app.reindex();
      const passes = await reload(app, async () => {
        expect(await app.rows('SELECT session_id FROM file_edits WHERE session_id NOT IN (SELECT session_id FROM events)')).toEqual([]);
      });
      expect(passes).toBe(5);
      expect(await outdated()).toEqual([]);
      const inPlace = await app.contents();
      expect(inPlace.file_edits).toHaveLength(5);
      expect(inPlace).toEqual(await freshBuild());
    },
  );

  it.each([['one process', false], ['two, with a restart before that file', true]])(
    'keeps its earlier file edits until its last file has been read, in %s',
    async (_, restarts) => {
      writeClaude(3000);
      session('other', 4000);
      await upgrade(0, [...AGE, 'UPDATE file_edits SET additions = 99']);
      const edits = () => app.rows('SELECT additions, count(*) AS n FROM file_edits GROUP BY additions');
      await app.reindex();
      for (let read = 1; read <= 3; read++) {
        await app.reindex();
        expect(app.hasOutdatedFiles()).toBe(true);
        expect(await edits()).toEqual([{ additions: 99, n: 3 }]);
        if (restarts && read === 3) {
          await restart(600_000);
          await app.reindex();
          expect(await edits()).toEqual([{ additions: 99, n: 3 }]);
        }
      }
      await app.reindex();
      expect(app.hasOutdatedFiles()).toBe(false);
      expect(await outdated()).toEqual([]);
      const inPlace = await app.contents();
      expect(inPlace.file_edits!.map((r) => r.additions)).not.toContain(99);
      await app.close();
      app.discard();
      app = await bootApp(0);
      await app.reindex();
      expect(inPlace).toEqual(await app.contents());
    },
  );

  it.each([['subagent', 'main'], ['main', 'subagent']] as const)(
    'keeps its title and PR when its %s file is deleted, and drops them with its last file',
    async (first, last) => {
      const paths = { main: file('claude'), subagent: subagentFile('x') };
      put(paths.main, [
        turn('claude', 'main-1', 'main'),
        { type: 'ai-title', sessionId: 'claude', aiTitle: 'Stored title' },
        { type: 'pr-link', sessionId: 'claude', prNumber: 7, prRepository: 'acme/app', prUrl: 'https://github.com/acme/app/pull/7', timestamp: '2026-01-01T10:00:09.000Z' },
      ], 2000);
      put(paths.subagent, [turn('claude', 'x-1', 'subagent', { isSidechain: true, agentId: 'x' })], 1000);
      session('other', 1000);
      app = await bootApp(0);
      await app.reindex();
      expect(await text('claude')).toEqual(['main', 'subagent']);

      rmSync(paths[first]);
      await app.reindex();
      expect(await text('claude')).toEqual([last]);
      expect(await app.rows(`SELECT title, title_derived, pr_url FROM sessions WHERE id = 'claude'`)).toEqual([
        { title: 'Stored title', title_derived: false, pr_url: 'https://github.com/acme/app/pull/7' },
      ]);

      rmSync(paths[last]);
      await app.reindex();
      expect(await text('claude')).toEqual([]);
      expect(await app.rows('SELECT session_id, title FROM titles')).toEqual([{ session_id: 'other', title: 'Title of other' }]);
      expect(await app.rows('SELECT * FROM pr_links')).toEqual([]);
    },
  );
});

describe('the indexer with auto-reindex off', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const startReload = async (): Promise<void> => {
    for (const [i, id] of ids.entries()) session(id, 1000 + i);
    await upgrade();
    app.lifecycle.startIndexer(logger);
    await passEnds(app);
    expect(app.isIndexReady()).toBe(true);
    expect(app.isReindexInFlight()).toBe(true);
  };

  it('reads until nothing is outdated, but stops for a pause and picks up a session that appears meanwhile', async () => {
    await startReload();
    app.lifecycle.pauseIndexing();
    await passEnds(app);
    expect(app.isReindexInFlight()).toBe(false);
    expect(await outdated()).toHaveLength(3);

    session('new', 100);
    await app.lifecycle.resumeIndexing();
    expect(app.hasOutdatedFiles()).toBe(true);
    expect(await text('new')).toEqual(['transcript text']);
    await idle(app);
    expect(app.hasOutdatedFiles()).toBe(false);
    expect(await outdated()).toEqual([]);
    expect(await app.rows(`SELECT session_id FROM events WHERE text_content = 'old rows'`)).toEqual([]);
  });

  it('stops after the current pass when the server shuts down', async () => {
    await startReload();
    app.lifecycle.stopIndexerTimer();
    await passEnds(app);
    expect(app.isReindexInFlight()).toBe(false);
    expect(await outdated()).toHaveLength(3);
  });

  it.each(['start', 'restart'])('reads everything after POST /api/indexer/%s when the first pass failed', async (action) => {
    for (const [i, id] of ids.entries()) session(id, 1000 + i);
    await upgrade();
    session('new', 100);
    app.failNextFinalizeForTests();
    app.lifecycle.startIndexer(logger);
    await passEnds(app);
    expect([app.isIndexReady(), app.isReindexInFlight()]).toEqual([false, false]);

    const fastify = Fastify();
    await (await import('../src/routes/index.js')).registerRoutes(fastify);
    expect((await fastify.inject({ method: 'POST', url: `/api/indexer/${action}` })).statusCode).toBe(200);
    await idle(app);
    expect(app.isIndexReady()).toBe(true);
    expect(await outdated()).toEqual([]);
    expect(await app.rows('SELECT DISTINCT text_content AS t FROM events')).toEqual([{ t: 'transcript text' }]);
    expect(await app.rows('SELECT id FROM sessions ORDER BY id')).toHaveLength(5);
    await fastify.close();
  });
});
