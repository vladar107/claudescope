import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { AgentConnector } from '../src/connectors/types.js';
import { bootApp, passWithFailedWrite, reload, scanAll, type App, type Row } from './index-upgrade-fixture.js';
import { mirrorRoot, writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';
import { jsonl, ts } from './helpers.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const root = mkdtempSync(join(tmpdir(), 'claudescope-scoped-'));
const M1 = randomUUID();
const work = join(root, 'world');
// Constant, as the paths are: the app that builds the fresh index serves every test and keeps what it read at its start.
const IDENTITY = JSON.stringify({ id: randomUUID(), installNonce: 'nonce', createdAt: '2026-01-01T00:00:00.000Z' });

let app: App;
let fresh: App | null = null;
let clock = 0;
let loads: string[] = [];
const unreadable = new Set<string>();
const broken = new Set<string>();

const claudeRoot = (machine?: string): string =>
  machine ? mirrorRoot(join(work, 'home', 'mirror'), machine, 'claude-code') : join(work, 'projects');
const file = (name: string, machine?: string): string => join(claudeRoot(machine), 'enc-proj', `${name}.jsonl`);

function touch(path: string): void {
  clock += 1;
  utimesSync(path, 1000 + clock, 1000 + clock);
}
function put(path: string, rows: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(rows));
  touch(path);
}
function grow(path: string, ...rows: unknown[]): void {
  appendFileSync(path, jsonl(rows));
  touch(path);
}

interface Turn { cwd?: string; edit?: string; call?: string; out?: number; extra?: object }
const reply = (sessionId: string, uuid: string, { cwd = '/tmp/proj', edit, call = `msg-${uuid}`, out = 5, extra }: Turn = {}): object => ({
  sessionId, cwd, isSidechain: false, type: 'assistant', uuid, parentUuid: null, timestamp: ts(clock++ % 60),
  message: {
    role: 'assistant', id: call, model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: out },
    content: [edit ? { type: 'tool_use', id: `call-${uuid}`, name: 'Edit', input: { file_path: edit, old_string: 'one', new_string: 'one\ntwo' } } : { type: 'text', text: `reply ${uuid}` }],
  },
  ...extra,
});
const prompt = (sessionId: string, uuid: string, text: string): object => ({
  sessionId, cwd: '/tmp/proj', isSidechain: false, type: 'user', uuid, parentUuid: null, timestamp: ts(clock++ % 60), message: { role: 'user', content: text },
});
const title = (sessionId: string, aiTitle: string): object => ({ type: 'ai-title', sessionId, aiTitle });

const patch = (connectors: readonly AgentConnector[]): void => {
  for (const c of connectors) {
    const load = c.loadSession.bind(c);
    c.loadSession = (id, paths, opts) => {
      loads.push(id);
      return load(id, paths.filter((p) => !unreadable.has(p)), opts);
    };
    const project = c.eventsProjectionSql.bind(c);
    c.eventsProjectionSql = (path, source) => {
      if (broken.has(path)) throw new Error('broken transcript');
      return project(path, source);
    };
  }
};

async function start(): Promise<void> {
  put(file('other'), [prompt('other', 'o-1', 'unrelated'), reply('other', 'o-2', { cwd: '/tmp/other', edit: '/tmp/other/a.ts' })]);
  app = await bootApp(0, patch);
  await app.reindex();
  await scanAll(app);
}
async function restart(): Promise<void> {
  await app.close();
  app = await bootApp(0, patch);
}

// An index that lost its last project link stores an empty list, a fresh one stores none.
const contentsOf = async (a: App): Promise<Record<string, Row[]>> => {
  const { meta, ...tables } = await a.contents();
  return { ...tables, meta: meta!.filter((r) => r.key !== 'project_links' || r.value !== '[]') };
};
async function expectFreshBuild(): Promise<void> {
  if (!fresh) {
    const { DUCKDB_PATH } = process.env;
    process.env.DUCKDB_PATH = join(root, 'fresh.duckdb');
    fresh = await bootApp(0);
    process.env.DUCKDB_PATH = DUCKDB_PATH;
  }
  await fresh.rebuildIndex();
  expect(await contentsOf(app)).toEqual(await contentsOf(fresh));
}

// A stale value in the row of an unrelated session tells which path the pass took.
async function reindexed(path: 'scoped' | 'full'): Promise<void> {
  await app.run(`UPDATE sessions SET surface = 'stale' WHERE id = 'other'`);
  await app.reindex();
  expect(await app.rows(`SELECT surface FROM sessions WHERE id = 'other'`)).toEqual([{ surface: path === 'scoped' ? 'stale' : null }]);
  await app.run(`UPDATE sessions SET surface = NULL WHERE id = 'other'`);
}
async function pass(path: 'scoped' | 'full'): Promise<void> {
  await reindexed(path);
  await expectFreshBuild();
}

const sessions = (columns: string): Promise<Row[]> => app.rows(`SELECT id, ${columns} FROM sessions WHERE id <> 'other' ORDER BY id`);
const editsOf = async (id: string): Promise<unknown[]> =>
  (await app.rows(`SELECT file_path FROM file_edits WHERE session_id = '${id}' ORDER BY file_path`)).map((r) => r.file_path);

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, 'home'), { recursive: true });
  writeFileSync(join(work, 'home', 'machine.json'), IDENTITY);
  process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
  process.env.CODEX_SESSIONS_DIR = join(work, 'codex');
  process.env.PI_SESSIONS_DIR = join(work, 'pi');
  process.env.CLAUDESCOPE_HOME = join(work, 'home');
  process.env.DUCKDB_PATH = join(work, 'index.duckdb');
  loads = [];
  unreadable.clear();
  broken.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  await app.close();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await fresh?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('after every pass the index equals a fresh build', () => {
  it('when files grow and a session appears, which leaves other sessions alone, and when a file is removed, which derives them again', async () => {
    put(file('a'), [prompt('a', 'a-1', 'first words'), reply('a', 'a-2')]);
    put(file('b'), [reply('b', 'b-1', { edit: '/tmp/proj/b.ts' })]);
    const subagent = join(claudeRoot(), 'enc-proj', 'b', 'subagents', 'agent-x.jsonl');
    put(subagent, [reply('b', 'x-1', { edit: '/tmp/proj/x.ts', extra: { isSidechain: true, agentId: 'x' } })]);
    await start();
    const other = async (): Promise<unknown[]> => [
      ...(await app.rows(`SELECT title, message_count FROM sessions WHERE id = 'other'`)),
      ...(await app.rows(`SELECT usage_canonical FROM events WHERE uuid = 'o-2'`)),
    ];
    const derived = await other();
    expect(derived).toEqual([{ title: 'unrelated', message_count: 2 }, { usage_canonical: true }]);

    grow(file('a'), reply('a', 'a-3'));
    await pass('scoped');
    grow(file('a'), reply('a', 'a-4', { edit: '/tmp/proj/a.ts' }));
    grow(subagent, reply('b', 'x-2', { edit: '/tmp/proj/x2.ts', extra: { isSidechain: true, agentId: 'x' } }));
    put(file('new'), [prompt('new', 'n-1', 'brand new'), reply('new', 'n-2', { edit: '/tmp/proj/n.ts' })]);
    await pass('scoped');
    expect(await sessions('title, message_count')).toEqual([
      { id: 'a', title: 'first words', message_count: 4 }, { id: 'b', title: '', message_count: 3 }, { id: 'new', title: 'brand new', message_count: 2 },
    ]);
    expect(await editsOf('b')).toEqual(['/tmp/proj/b.ts', '/tmp/proj/x.ts', '/tmp/proj/x2.ts']);

    await app.run(`UPDATE sessions SET title = 'marked', message_count = 99 WHERE id = 'other'`);
    await app.run(`UPDATE events SET usage_canonical = FALSE WHERE uuid = 'o-2'`);
    grow(file('a'), reply('a', 'a-5'));
    await reindexed('scoped');
    expect(await other()).toEqual([{ title: 'marked', message_count: 99 }, { usage_canonical: false }]);
    rmSync(subagent);
    await pass('full');
    expect(await other()).toEqual(derived);
    expect(await editsOf('b')).toEqual(['/tmp/proj/b.ts']);
    grow(file('b'), reply('b', 'b-2'));
    await pass('scoped');
  });

  it('when a file moves to another session, and when it gains one with a smaller id', async () => {
    put(file('stays'), [reply('old', 's-1', { edit: '/tmp/proj/s.ts' })]);
    put(file('moves'), [reply('old', 'm-1', { edit: '/tmp/proj/m.ts', out: 50 })]);
    put(file('gains'), [reply('m', 'g-1', { edit: '/tmp/proj/g.ts' })]);
    await start();
    expect(await editsOf('old')).toEqual(['/tmp/proj/m.ts', '/tmp/proj/s.ts']);

    put(file('moves'), [reply('new', 'm-1', { edit: '/tmp/proj/m.ts', out: 50 })]);
    await pass('scoped');
    expect(await sessions('output_tokens')).toEqual([{ id: 'm', output_tokens: 5 }, { id: 'new', output_tokens: 50 }, { id: 'old', output_tokens: 5 }]);
    expect([await editsOf('old'), await editsOf('new')]).toEqual([['/tmp/proj/s.ts'], ['/tmp/proj/m.ts']]);

    grow(file('gains'), reply('a', 'g-2', { edit: '/tmp/proj/g2.ts' }));
    await pass('scoped');
    put(file('stays'), [reply('new', 's-1', { edit: '/tmp/proj/s.ts' })]);
    await pass('scoped');
    expect((await sessions('message_count')).map((r) => r.id)).toEqual(['a', 'm', 'new']);
  });

  it('when the copies of a session on two machines grow, and the winning one goes', async () => {
    writeMirrorMachine(join(work, 'home', 'mirror'), M1);
    const copy = [title('s', 'Remote title'), reply('s', 's-1', { edit: '/tmp/proj/s.ts' })];
    const [local, remote] = [file('s'), file('s', M1)];
    put(local, [title('s', 'Local title'), copy[1]]);
    put(remote, copy);
    put(file('late', M1), [reply('late', 'l-1', { edit: '/tmp/proj/l.ts' })]);
    await start();

    grow(local, reply('s', 's-local'));
    await pass('scoped');
    grow(remote, reply('s', 's-remote', { edit: '/tmp/proj/r.ts' }));
    await pass('scoped');
    expect(await sessions('title, message_count')).toEqual([{ id: 'late', title: '', message_count: 1 }, { id: 's', title: 'Local title', message_count: 2 }]);
    expect(await app.rows('SELECT * FROM shadowed_sessions')).toEqual([{ file_path: remote, session_id: 's' }]);

    put(file('late'), [reply('late', 'l-1', { edit: '/tmp/proj/l.ts' }), reply('late', 'l-2')]);
    await pass('full');
    rmSync(local);
    await pass('full');
    expect(await sessions('title, message_count')).toEqual([{ id: 'late', title: '', message_count: 2 }, { id: 's', title: 'Remote title', message_count: 2 }]);
    grow(remote, reply('s', 's-remote-2'));
    await pass('scoped');

    put(file('late'), [reply('else', 'l-1')]);
    await reindexed('scoped');
    await pass('scoped');
    expect(await sessions(`machine_id = '${M1}' AS remote`)).toEqual([{ id: 'else', remote: false }, { id: 'late', remote: true }, { id: 's', remote: true }]);
  });

  it('when an edit call arrives for the shadowed one of two sessions in a file', async () => {
    writeMirrorMachine(join(work, 'home', 'mirror'), M1);
    put(file('s'), [reply('s', 's-1')]);
    put(file('two', M1), [reply('a', 'a-1', { edit: '/tmp/proj/a.ts' }), reply('s', 's-1')]);
    await start();
    grow(file('two', M1), reply('s', 's-2', { edit: '/tmp/proj/s.ts' }));
    await pass('scoped');
  });

  it('when an edit call arrives for the other session in a file, which counts for the session of the file', async () => {
    put(file('shared'), [reply('a', 'a-1', { edit: '/tmp/proj/a.ts' }), reply('b', 'b-1')]);
    put(file('a-more'), [reply('a', 'a-2')]);
    await start();
    expect(await editsOf('a')).toEqual(['/tmp/proj/a.ts']);

    loads = [];
    grow(file('shared'), reply('b', 'b-3', { edit: '/tmp/proj/b.ts' }));
    await pass('scoped');
    expect(loads).toContain('a');
    expect(await editsOf('a')).toEqual(['/tmp/proj/a.ts', '/tmp/proj/b.ts']);

    loads = [];
    grow(file('a-more'), reply('a', 'a-3'));
    await pass('scoped');
    expect(loads).toEqual([]);
    expect(await editsOf('a')).toEqual(['/tmp/proj/a.ts', '/tmp/proj/b.ts']);
  });

  it('when a file grows during and after the reload that follows an upgrade', async () => {
    for (const id of ['a', 'b']) put(file(id), [prompt(id, `${id}-1`, `words of ${id}`), reply(id, `${id}-2`, { edit: `/tmp/proj/${id}.ts` })]);
    await start();
    await app.run(`UPDATE events SET text_content = 'old rows'`);
    await app.run(`UPDATE meta SET value = 'another-version' WHERE key = 'schema_signature'`);
    await restart();
    await app.reindex();
    grow(file('a'), reply('a', 'a-3'));
    expect(await reload(app)).toBeGreaterThan(1);
    await expectFreshBuild();
    grow(file('b'), reply('b', 'b-3', { edit: '/tmp/proj/b3.ts' }));
    await pass('scoped');
  });

  it('when the counted copy of a billed call moves between sessions', async () => {
    const [s1, s2, s3] = ['s1', 's2', 's3'].map((s) => reply(s, `${s}-own`));
    put(file('s1'), [s1, reply('s1', 'x-1', { call: 'x', out: 20 })]);
    put(file('s2'), [s2, reply('s2', 'y-2', { call: 'y', out: 10 })]);
    put(file('s3'), [s3, reply('s3', 'y-3', { call: 'y', out: 30 })]);
    await start();
    const output = async (): Promise<unknown[]> => (await sessions('output_tokens')).map((r) => r.output_tokens);
    expect(await output()).toEqual([25, 5, 35]);

    grow(file('s2'), reply('s2', 'x-2', { call: 'x', out: 40 }));
    await pass('scoped');
    expect(await output()).toEqual([5, 45, 35]);

    put(file('s2'), [s2, reply('s2', 'y-2', { call: 'y', out: 60 })]);
    await pass('scoped');
    expect(await output()).toEqual([25, 65, 5]);

    grow(file('s1'), reply('s1', 'z-1', { call: 'z', out: 7 }));
    grow(file('s3'), reply('s3', 'z-3', { call: 'z', out: 9, extra: { forkedFrom: { sessionId: 's1', messageUuid: 'z-1' } } }));
    await pass('scoped');
    expect(await output()).toEqual([32, 65, 5]);

    put(file('s2'), [s2]);
    await pass('scoped');
    expect(await output()).toEqual([32, 5, 35]);
  });

  it('when a local project that links a remote session appears and goes', async () => {
    const [remoteFoo, localFoo] = ['/home/remote/src/foo', join(homedir(), 'src', 'foo')];
    writeMirrorMachine(join(work, 'home', 'mirror'), M1, JSON.stringify({ id: M1, name: 'laptop', home: '/home/remote' }));
    put(file('rem', M1), [reply('rem', 'r-1', { cwd: remoteFoo })]);
    put(file('loc'), [reply('loc', 'l-1')]);
    await start();
    const projects = async (): Promise<unknown[]> => (await sessions('project_cwd')).map((r) => r.project_cwd);
    expect(await projects()).toEqual(['/tmp/proj', remoteFoo]);

    put(file('loc'), [reply('loc', 'l-1', { cwd: localFoo })]);
    await pass('scoped');
    expect(await projects()).toEqual([localFoo, localFoo]);
    grow(file('rem', M1), reply('rem', 'r-2', { cwd: remoteFoo }));
    await pass('scoped');
    expect(await projects()).toEqual([localFoo, localFoo]);

    put(file('loc'), [reply('loc-2', 'l-1')]);
    await pass('scoped');
    expect(await projects()).toEqual(['/tmp/proj', remoteFoo]);
  });

  it('when a title, a PR link and a compaction arrive, also for the session of another file', async () => {
    put(file('a'), [prompt('a', 'a-1', 'first words'), reply('a', 'a-2')]);
    put(file('b'), [prompt('b', 'b-1', 'words of b')]);
    await start();
    expect(await sessions('title, title_derived')).toEqual([{ id: 'a', title: 'first words', title_derived: true }, { id: 'b', title: 'words of b', title_derived: true }]);

    const marks = (id: string): object[] => [
      title(id, `Title of ${id}`),
      { type: 'pr-link', sessionId: id, prNumber: 7, prRepository: 'acme/app', prUrl: `https://github.com/acme/app/pull/${id}`, timestamp: ts(9) },
      { type: 'system', subtype: 'compact_boundary', sessionId: id, uuid: `c-${id}`, isSidechain: false, timestamp: ts(9), compactMetadata: { trigger: 'auto', preTokens: 100 } },
    ];
    grow(file('a'), ...marks('a'));
    await pass('scoped');
    grow(file('a'), ...marks('b'));
    await pass('scoped');
    expect(await sessions('title, title_derived, pr_url, compaction_count')).toEqual(
      ['a', 'b'].map((id) => ({ id, title: `Title of ${id}`, title_derived: false, pr_url: `https://github.com/acme/app/pull/${id}`, compaction_count: 1 })),
    );
  });
});

describe('a pass that removes deleted files stops at a failed write', () => {
  const failingAt = (table: string, path: string): Promise<void> =>
    passWithFailedWrite(new RegExp(`^\\s*DELETE FROM ${table}\\b.*\\b${basename(path)}'`), () =>
      expect(app.reindex()).rejects.toThrow('injected write failure'));
  async function expectRest(): Promise<void> {
    await expectFreshBuild();
    const version = app.getDataVersion();
    expect(await app.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    expect(app.getDataVersion()).toBe(version);
  }

  it.each([
    ['comes back, untouched by the failed removal', 'read_positions', true],
    ['comes back, removed by half', 'compactions', true],
    ['stays away', 'compactions', false],
  ] as const)('and the file it stopped at %s', async (_, table, back) => {
    const [a, part, b] = [file('a'), file('a-part'), file('b')];
    put(a, [reply('a', 'a-1', { edit: '/tmp/proj/a.ts' })]);
    put(part, [reply('keeps', 'p-1', { edit: '/tmp/proj/p.ts' })]);
    put(b, [title('b', 'Title of b'), reply('b', 'b-1', { edit: '/tmp/proj/b.ts' })]);
    put(file('keeps'), [reply('keeps', 'k-1', { edit: '/tmp/proj/k.ts' })]);
    await start();
    const { loadSessionData } = await import('../src/data/sessions/loader.js');
    const before = await app.rows(`SELECT * FROM sessions WHERE id = 'b'`);
    const old = { content: readFileSync(b), time: statSync(b).mtime };

    for (const path of [a, part, b]) rmSync(path);
    await failingAt(table, b);
    const left = [b, file('keeps'), file('other')];
    expect((await app.rows('SELECT path FROM files ORDER BY path')).map((r) => r.path)).toEqual(left);
    expect((await app.rows('SELECT DISTINCT file_path FROM events ORDER BY file_path')).map((r) => r.file_path)).toEqual(
      table === 'compactions' ? left.slice(1) : left,
    );

    if (back) {
      writeFileSync(b, old.content);
      utimesSync(b, old.time, old.time);
    }
    await app.reindex();
    expect((await sessions('message_count')).map((r) => r.id)).toEqual(back ? ['b', 'keeps'] : ['keeps']);
    expect(await app.rows(`SELECT * FROM sessions WHERE id = 'b'`)).toEqual(back ? before : []);
    if (back) expect((await loadSessionData('b')).mainEvents.filter((e) => e.type === 'assistant')).toMatchObject([{ uuid: 'b-1' }]);
    expect([await editsOf('a'), await editsOf('b'), await editsOf('keeps')]).toEqual([[], back ? ['/tmp/proj/b.ts'] : [], ['/tmp/proj/k.ts']]);
    await expectRest();
  });

  it('and the file with the counted copy of a billed call comes back without it', async () => {
    put(file('s1'), [reply('s1', 's1-own'), reply('s1', 'x-1', { call: 'x', out: 20, edit: '/tmp/proj/old.ts' })]);
    put(file('s2'), [reply('s2', 's2-own'), reply('s2', 'x-2', { call: 'x', out: 10 })]);
    await start();
    const counted = (): Promise<Row[]> => app.rows(`SELECT uuid FROM events WHERE message_id = 'x' AND usage_canonical`);
    expect(await counted()).toEqual([{ uuid: 'x-1' }]);
    expect(await sessions('input_tokens, output_tokens')).toEqual([{ id: 's1', input_tokens: 20, output_tokens: 25 }, { id: 's2', input_tokens: 10, output_tokens: 5 }]);
    const [own] = await app.rows(`SELECT total_cost_usd AS cost FROM sessions WHERE id = 's2'`);

    rmSync(file('s1'));
    await failingAt('compactions', file('s1'));
    put(file('s1'), [reply('s1', 's1-own', { edit: '/tmp/proj/new.ts' })]);
    await app.reindex();
    expect(await counted()).toEqual([{ uuid: 'x-2' }]);
    expect(await sessions('input_tokens, output_tokens')).toEqual([{ id: 's1', input_tokens: 10, output_tokens: 5 }, { id: 's2', input_tokens: 20, output_tokens: 15 }]);
    expect((await app.rows(`SELECT total_cost_usd AS cost FROM sessions WHERE id = 's2'`))[0]!.cost).toBeGreaterThan(Number(own!.cost));
    expect(await editsOf('s1')).toEqual(['/tmp/proj/new.ts']);
    await expectRest();
  });
});

describe('the path a pass takes', () => {
  it('is the full one after a restart, a failed file, a failed finalize, and with a relink', async () => {
    const more = (n: number): void => grow(file('a'), reply('a', `a-${n}`, { edit: `/tmp/proj/${n}.ts` }));
    put(file('a'), [reply('a', 'a-1')]);
    await start();
    await restart();
    more(2);
    await reindexed('full');

    put(file('bad'), [reply('bad', 'bad-1')]);
    broken.add(file('bad'));
    more(3);
    await reindexed('full');
    broken.clear();
    app.expireFailedLoadBackoffForTests();
    await pass('scoped');

    more(4);
    app.failNextFinalizeForTests();
    await expect(app.reindex()).rejects.toThrow('injected finalize failure');
    await pass('full');

    writeMirrorMachine(join(work, 'home', 'mirror'), M1, JSON.stringify({ id: M1, name: 'laptop', home: '/home/remote' }));
    more(5);
    await reindexed('full');
    more(6);
    await pass('scoped');
  });
});

describe('reading a session for its file edits', () => {
  const at = '2026-06-01T10:01:00.000Z';
  const piMessage = (id: string, message: object): object => ({ type: 'message', id, parentId: null, timestamp: at, message });
  const codexItem = (payload: object): object => ({ type: 'response_item', timestamp: at, payload });
  const lines = {
    'claude-code': {
      text: (n: number) => [reply('grows', `t-${n}`)],
      edit: (n: number) => [reply('grows', `e-${n}`, { edit: `/tmp/proj/${n}.ts` })],
    },
    codex: {
      text: (n: number) => [codexItem({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `reply ${n}` }] })],
      edit: (n: number) => [
        codexItem({ type: 'custom_tool_call', name: 'apply_patch', call_id: `c-${n}`, input: `*** Begin Patch\n*** Update File: /tmp/proj/${n}.ts\n@@\n-a\n+b\n*** End Patch` }),
        codexItem({ type: 'custom_tool_call_output', call_id: `c-${n}`, output: 'Done!' }),
      ],
    },
    pi: {
      text: (n: number) => [piMessage(`t-${n}`, { role: 'user', content: [{ type: 'text', text: `more ${n}` }] })],
      edit: (n: number) => [
        piMessage(`e-${n}`, { role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai', content: [{ type: 'toolCall', id: `c-${n}`, name: 'edit', arguments: { path: `/tmp/proj/${n}.ts`, edits: [{ oldText: 'x', newText: 'y\nz' }] } }] }),
        piMessage(`r-${n}`, { role: 'toolResult', toolCallId: `c-${n}`, toolName: 'edit', isError: false, content: [{ type: 'text', text: 'ok' }] }),
      ],
    },
  };
  const loadedBy = async (read: () => Promise<void>): Promise<string[]> => {
    loads = [];
    await read();
    return loads;
  };

  it.each([
    ['claude-code', 'only when an edit call arrives', []],
    ['codex', 'only when an edit call arrives', []],
    ['pi', 'after every change', ['grows']],
  ] as const)('of %s happens %s', async (agent, _, afterText) => {
    const path = writeAgentSession(agent, { 'claude-code': claudeRoot(), codex: join(work, 'codex'), pi: join(work, 'pi') }[agent], { sessionId: 'grows' });
    const { text, edit } = lines[agent];
    const after = (rows: unknown[]): Promise<string[]> => {
      grow(path, ...rows);
      return loadedBy(() => reindexed('scoped'));
    };
    await start();
    expect(loads).toEqual(['other']);
    expect(await after(text(1))).toEqual([]);
    expect(await after(edit(2))).toEqual(['grows']);
    expect(await after(text(3))).toEqual(afterText);
    expect(await after(edit(4))).toEqual(['grows']);
    expect(await editsOf('grows')).toEqual(['/tmp/proj/2.ts', '/tmp/proj/4.ts']);

    // A restart only forgets which edits are extracted, in the same way for every agent.
    if (agent === 'claude-code') {
      await restart();
      grow(path, ...text(5));
      expect(await loadedBy(() => reindexed('full'))).toEqual(['grows']);
      expect(await after(text(6))).toEqual(afterText);
    }
    await expectFreshBuild();
  });

  it.each([['one of its files', 1], ['any of its files', 2]])('is tried again on the next change when it could not read %s', async (_, hidden) => {
    const paths = [join(claudeRoot(), 'enc-proj', 'a', 'subagents', 'agent-x.jsonl'), file('a')];
    put(paths[0]!, [reply('a', 'x-1', { edit: '/tmp/proj/x.ts', extra: { isSidechain: true, agentId: 'x' } })]);
    put(paths[1]!, [reply('a', 'a-1')]);
    await start();

    for (const p of paths.slice(0, hidden)) unreadable.add(p);
    grow(file('a'), reply('a', 'a-2', { edit: '/tmp/proj/a.ts' }));
    expect(await loadedBy(() => reindexed('scoped'))).toEqual(['a']);
    expect(await editsOf('a')).toEqual(hidden === 1 ? ['/tmp/proj/a.ts'] : []);

    unreadable.clear();
    grow(file('a'), reply('a', 'a-3'));
    expect(await loadedBy(() => reindexed('scoped'))).toEqual(['a']);
    expect(await editsOf('a')).toEqual(['/tmp/proj/a.ts', '/tmp/proj/x.ts']);
    grow(file('a'), reply('a', 'a-4'));
    expect(await loadedBy(() => reindexed('scoped'))).toEqual([]);
    await expectFreshBuild();
  });
});

describe('file edits that could not be written', () => {
  const failing = (session: string): Promise<void> =>
    passWithFailedWrite(new RegExp(`INSERT INTO file_edits VALUES \\('${session}'`), async () => void (await app.reindex()));
  async function expectNoWork(): Promise<void> {
    loads = [];
    const version = app.getDataVersion();
    await reindexed('scoped');
    expect([loads, app.getDataVersion()]).toEqual([[], version]);
  }

  it('are tried again without a change, less often after every failure', async () => {
    put(file('a'), [reply('a', 'a-1', { edit: '/tmp/proj/1.ts' })]);
    await start();
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    grow(file('a'), reply('a', 'a-2', { edit: '/tmp/proj/2.ts' }));
    await failing('a');
    for (const seconds of [60, 120, 240, 480, 960, 1920, 3600, 3600]) {
      now += seconds * 1000 - 1;
      await expectNoWork();
      now += 1;
      await failing('a');
    }
    expect(await editsOf('a')).toEqual([]);

    now += 3_600_000;
    await app.reindex();
    expect(await editsOf('a')).toEqual(['/tmp/proj/1.ts', '/tmp/proj/2.ts']);
    await expectFreshBuild();
    app.expireFailedLoadBackoffForTests();
    await expectNoWork();
    grow(file('a'), reply('a', 'a-3', { edit: '/tmp/proj/3.ts' }));
    await pass('scoped');
  });

  it('are tried again at once when their session changes, but not when another one does', async () => {
    for (const id of ['a', 'b']) put(file(id), [reply(id, `${id}-1`, { edit: `/tmp/proj/${id}.ts` })]);
    await start();
    grow(file('a'), reply('a', 'a-2', { edit: '/tmp/proj/a2.ts' }));
    await failing('a');

    loads = [];
    grow(file('b'), reply('b', 'b-2', { edit: '/tmp/proj/b2.ts' }));
    await reindexed('scoped');
    expect(loads).toEqual(['b']);
    grow(file('a'), reply('a', 'a-3'));
    await pass('scoped');
    expect(await editsOf('a')).toEqual(['/tmp/proj/a.ts', '/tmp/proj/a2.ts']);
    app.expireFailedLoadBackoffForTests();
    await expectNoWork();
  });

  it('are not tried again by themselves when a transcript could not be read', async () => {
    put(file('a'), [reply('a', 'a-1', { edit: '/tmp/proj/a.ts' })]);
    await start();
    unreadable.add(file('a'));
    grow(file('a'), reply('a', 'a-2', { edit: '/tmp/proj/a2.ts' }));
    await reindexed('scoped');
    expect(await editsOf('a')).toEqual([]);
    unreadable.clear();
    app.expireFailedLoadBackoffForTests();
    await expectNoWork();
  });

  it.each([
    ['its file grew', () => grow(file('a'), reply('a', 'a-2', { edit: '/tmp/proj/a2.ts' })), ['/tmp/proj/a.ts', '/tmp/proj/a2.ts']],
    ['one of its files was removed', () => rmSync(file('a-more')), ['/tmp/proj/a.ts']],
    ['one of its files moved to another session', () => put(file('a-more'), [reply('b', 'm-1', { edit: '/tmp/proj/m.ts' })]), ['/tmp/proj/a.ts']],
  ])('are written after a restart when %s', async (_, change, edits) => {
    put(file('a'), [reply('a', 'a-1', { edit: '/tmp/proj/a.ts' })]);
    if (edits.length === 1) put(file('a-more'), [reply('a', 'm-1', { edit: '/tmp/proj/m.ts' })]);
    await start();
    change();
    await failing('a');
    expect(await editsOf('a')).toEqual([]);

    await restart();
    await app.reindex();
    await reload(app);
    expect(await editsOf('a')).toEqual(edits);
    await expectFreshBuild();
    await expectNoWork();
  });

  it.each([
    ['before', async () => {
      app.expireFailedLoadBackoffForTests();
      await reload(app);
    }],
    ['after', async () => {
      await passWithFailedWrite(/INSERT INTO file_edits VALUES \('a'/, async () => void (await reload(app)));
      app.expireFailedLoadBackoffForTests();
      await app.reindex();
    }],
  ])('do not keep the old rows of an unchanged file after an upgrade, when they are due %s the reload', async (_, retry) => {
    put(file('a'), [reply('a', 'a-1', { edit: '/tmp/proj/a.ts' })]);
    put(file('a-more'), [reply('a', 'm-1', { edit: '/tmp/proj/m.ts' }), reply('a', 'm-2')]);
    await start();
    await app.run(`UPDATE events SET text_content = 'old rows'`);
    await app.run(`UPDATE meta SET value = 'another-version' WHERE key = 'schema_signature'`);
    await restart();
    grow(file('a'), reply('a', 'a-2', { edit: '/tmp/proj/a2.ts' }));
    await failing('a');
    const old = (): Promise<Row[]> => app.rows(`SELECT DISTINCT file_path FROM events WHERE text_content = 'old rows' ORDER BY file_path`);
    expect(await old()).toEqual([{ file_path: file('a-more') }, { file_path: file('other') }]);

    await retry();
    expect(await old()).toEqual([]);
    expect(await app.outdated()).toEqual([]);
    expect(await editsOf('a')).toEqual(['/tmp/proj/a.ts', '/tmp/proj/a2.ts', '/tmp/proj/m.ts']);
    await expectFreshBuild();
    await expectNoWork();
  });
});
