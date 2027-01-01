import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LiveCountResponse, LiveResponse } from '@claudescope/shared';
import { modelCall, FREEHAND_T0, writeFreehandSession } from './freehand-fixture.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { envDir, putLines, sandboxHome } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl, sleep, until } from './helpers.js';
import { rows } from './mirror-fixture.js';
import { chmodStopsReads, lock, passOf, unlock } from './unreadable-fixture.js';
import {
  claudePath, claudeRows, DAY, detailOf, factOf, factsOf, filesBelow, forgetKeepSettings, get, keep, KEPT, keptClaude, keptIds, keptState, sessionIds,
  sessionsOf, settle, SETTINGS, shown, start, stop, withKept, writeClaude, writeClaudeRun, type World,
} from './kept-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

sandboxUser();
let world: World | undefined;
let w: World;

const textOf = async (id: string): Promise<string> => JSON.stringify((await detailOf(w, id)).thread);
const del = (url: string) => w.app.inject({ method: 'DELETE', url });
const delSession = (id: string) => del(`/api/kept/sessions/${id}`);
const moveClock = (ms: number): void => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const now = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => now.call(Date) + ms);
};

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (world) await stop(world);
  for (const dir of ['.claude', '.freehand', '.claudescope']) rmSync(join(sandboxHome(), dir), { recursive: true, force: true });
  mkdirSync(envDir('CLAUDE_PROJECTS_DIR'), { recursive: true });
  keep(true);
  w = world = await start();
});
afterEach(() => {
  unlock();
  forgetKeepSettings();
  vi.restoreAllMocks();
});
afterAll(async () => {
  if (world) await stop(world);
});

describe('the link of a transcript', () => {
  it('follows a file that the agent writes to, and one that it replaces', async () => {
    const path = writeClaude('grows', ['first prompt', 'first answer']);
    chmodSync(path, 0o440);
    await settle(w);
    const link = keptClaude(path);
    expect(factOf(link)).toEqual(factOf(path));

    chmodSync(path, 0o640);
    appendFileSync(path, jsonl(claudeRows('grows', ['', '', 'second prompt', 'second answer']).slice(2)));
    bumpMtime(path);
    await settle(w);
    expect(factOf(link)).toEqual(factOf(path));

    const old = factOf(path);
    writeFileSync(`${path}.tmp`, jsonl(claudeRows('grows', ['rewritten prompt', 'rewritten answer'])));
    renameSync(`${path}.tmp`, path);
    bumpMtime(path);
    expect(factOf(path).ino).not.toBe(old.ino);
    await settle(w);
    const last = factOf(path);
    expect(factOf(link)).toEqual(last);

    rmSync(path);
    await settle(w);
    expect(factOf(link)).toEqual(last);
    expect(await textOf('grows')).toContain('rewritten answer');
    expect(await textOf('grows')).not.toContain('second answer');
  });

  it('waits after the first pass over an index from before the setting, and GET /api/kept counts the ones that wait', async () => {
    const paths = ['one', 'two', 'three'].map((id) => writeClaude(id));
    keep(false);
    await settle(w);
    keep(true);
    w = world = await start(w);
    await w.server.reindex();
    expect(filesBelow(KEPT)).toEqual([]);
    expect(w.server.hasKeptWork()).toBe(true);
    expect(await keptState(w)).toMatchObject({ enabled: true, waiting: 3 });
    await settle(w);
    expect(filesBelow(KEPT)).toEqual(paths.map(keptClaude).sort());
    expect(await keptState(w)).toMatchObject({ waiting: 0 });
  });

  it('is made and removed without another request when the setting is changed on the settings page', async () => {
    const path = writeClaude('asked');
    forgetKeepSettings();
    await settle(w);
    const put = (on: boolean) => w.app.inject({ method: 'PUT', url: '/api/settings', payload: { set: { keepDeletedSessions: on } } });
    expect((await put(true)).statusCode).toBe(200);
    await until(() => existsSync(keptClaude(path)));
    expect((await put(false)).statusCode).toBe(200);
    await until(() => !existsSync(keptClaude(path)));
    await settle(w);
    expect(existsSync(path)).toBe(true);
  });
});

describe('a transcript that the agent moves within its source', () => {
  const moves: [string, (from: string, to: string) => void][] = [
    ['by a rename', renameSync],
    ['by a copy', (from, to) => {
      copyFileSync(from, to);
      rmSync(from);
    }],
  ];
  it.each(moves)('shows once, also after it is deleted there (%s)', async (_, move) => {
    const path = writeClaude('moved');
    writeClaude('other');
    await settle(w);
    const before = await shown(w);
    const to = claudePath('moved', '-tmp-elsewhere');
    mkdirSync(dirname(to), { recursive: true });
    move(path, to);
    await settle(w);
    expect(await shown(w)).toEqual(before);
    expect(await rows("SELECT DISTINCT file_path FROM events WHERE session_id = 'moved'")).toEqual([{ file_path: to }]);
    expect(factOf(keptClaude(to))).toEqual(factOf(to));
    // A copy is another file, which does not tell where it comes from.
    if (move === renameSync) expect(existsSync(keptClaude(path))).toBe(false);
    rmSync(to);
    await settle(w);
    expect(await shown(w)).toEqual(withKept(before, ({ id }) => id === 'moved'));
  });

  it('shows once when it was deleted before and comes back at another path', async () => {
    const path = writeClaude('restored');
    await settle(w);
    const before = await shown(w);
    const content = readFileSync(path);
    rmSync(path);
    await settle(w);
    expect(await keptIds(w)).toEqual(['restored']);
    const to = claudePath('restored', '-tmp-elsewhere');
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, content);
    await settle(w);
    expect(await shown(w)).toEqual(before);
    expect(await rows("SELECT DISTINCT file_path FROM events WHERE session_id = 'restored'")).toEqual([{ file_path: to }]);
    rmSync(to);
    await settle(w);
    expect(await shown(w)).toEqual(withKept(before, () => true));
  });
});

describe('a kept session', () => {
  it('cannot be resumed, is not live, and can be searched', async () => {
    const path = writeClaude('recent', ['find the zebrafish', 'found']);
    const other = writeClaude('present');
    for (const p of [path, other]) utimesSync(p, new Date(), new Date());
    const live = async (): Promise<unknown> => ({
      ids: (await get<LiveResponse>(w, '/api/live?windowMin=60')).sessions.map((s) => s.meta.id).sort(),
      count: (await get<LiveCountResponse>(w, '/api/live/count?windowMin=60')).count,
    });
    await settle(w);
    expect((await detailOf(w, 'recent')).resume).toBeDefined();
    expect(await live()).toEqual({ ids: ['present', 'recent'], count: 2 });
    rmSync(path);
    await settle(w);
    for (const restart of [false, true]) {
      if (restart) {
        w = world = await start(w);
        await settle(w);
      }
      const detail = await detailOf(w, 'recent');
      expect(detail.meta.kept).toBe(true);
      expect(detail.resume).toBeUndefined();
      expect(await live()).toEqual({ ids: ['present'], count: 1 });
      const found = await get<{ sessions: { sessionId: string }[] }>(w, '/api/search?q=zebrafish');
      expect(JSON.stringify(found)).toContain('recent');
    }
  });

  it('keeps its rows while the link cannot be loaded, until a later pass can', async () => {
    const path = writeClaude('failing');
    await settle(w);
    const before = await shown(w);
    const events = (): Promise<unknown> => rows('SELECT uuid, session_id, text_content FROM events ORDER BY ALL');
    const right = await events();
    const load = vi.spyOn(w.server.connectorById('claude-code'), 'eventsProjectionSql').mockImplementation(() => {
      throw new Error('injected load failure');
    });
    rmSync(path);
    for (let i = 0; i < 3; i++) {
      expect(await passOf(w.server)).toMatchObject({ failed: 1 });
      expect(await events()).toEqual(right);
      expect(await sessionIds(w)).toEqual(['failing']);
    }
    load.mockRestore();
    await settle(w);
    expect(await events()).toEqual(right);
    expect(await shown(w)).toEqual(withKept(before, () => true));
  });

  it.runIf(chmodStopsReads)('keeps its rows while the link cannot be read, also after a restart', async () => {
    const path = writeClaude('locked');
    await settle(w);
    const before = await shown(w);
    rmSync(path);
    lock(keptClaude(path));
    for (const restart of [false, true]) {
      if (restart) w = world = await start(w);
      await passOf(w.server);
      await passOf(w.server);
      expect((await sessionsOf(w)).map((s) => [s.id, s.messageCount])).toEqual([['locked', before.list.locked!.messageCount]]);
    }
    unlock();
    await settle(w);
    expect(await shown(w)).toEqual(withKept(before, () => true));
  });
});

describe('a FreeHand fork whose parent is deleted', () => {
  it('counts only its own usage when it is read again after that, and when it is deleted too', async () => {
    const root = envDir('FREEHAND_SESSIONS_DIR');
    const said = (s: number, kind: string, text: string) => ({ ts: FREEHAND_T0 + s, turn: 1, kind, text, images: 0 });
    const shared = [said(1, 'user', 'chart the trench'), modelCall(2, 1), said(3, 'assistant', 'Charted.')];
    const parent = writeFreehandSession(root, '20260801-090000-parent', shared);
    const fork = writeFreehandSession(root, '20260801-100000-fork', [...shared, modelCall(3600, 2, { input_tokens: 7, output_tokens: 3 })], { created: '2026-08-01T10:00:00+0000' });
    const tokens = async (): Promise<unknown> => Object.fromEntries((await sessionsOf(w)).map((s) => [s.id, s.totalTokens]));
    const right = { '20260801-090000-parent': 1050, '20260801-100000-fork': 10 };
    await settle(w);
    expect(await tokens()).toEqual(right);
    rmSync(dirname(dirname(parent)), { recursive: true });
    await settle(w);
    expect(await tokens()).toEqual(right);
    appendFileSync(fork, jsonl([modelCall(3700, 3, { input_tokens: 5, output_tokens: 5 })]));
    bumpMtime(fork);
    await settle(w);
    expect(await tokens()).toEqual({ ...right, '20260801-100000-fork': 20 });
    rmSync(dirname(dirname(fork)), { recursive: true });
    await settle(w);
    await w.server.rebuildIndex();
    await settle(w);
    expect(await tokens()).toEqual({ ...right, '20260801-100000-fork': 20 });
    expect(await keptIds(w)).toEqual(Object.keys(right));
  });
});

// FreeHand keeps a folder for each session, and the other files in it can outlive the journal.
it('counts the records of a FreeHand fork once when only the journal of the parent is deleted', async () => {
  const root = envDir('FREEHAND_SESSIONS_DIR');
  const shared = [
    { ts: FREEHAND_T0 + 1, turn: 1, kind: 'user', text: 'chart the trench', images: 0 },
    modelCall(2, 1),
    { ts: FREEHAND_T0 + 3, turn: 1, kind: 'tool_call', tool: 'bash', args: JSON.stringify({ command: 'ls' }) },
  ];
  const parent = writeFreehandSession(root, '20260801-090000-parent', shared);
  writeFreehandSession(root, '20260801-100000-fork', [...shared, modelCall(3600, 2, { input_tokens: 7, output_tokens: 3 })], { created: '2026-08-01T10:00:00+0000' });
  await settle(w);
  const counts = async (): Promise<unknown> => (await sessionsOf(w)).map((s) => [s.id, s.totalTokens, s.toolCallCount]);
  const right = [['20260801-090000-parent', 1050, 1], ['20260801-100000-fork', 10, 0]];
  expect(await counts()).toEqual(right);
  rmSync(parent);
  await settle(w);
  expect(await counts()).toEqual(right);
  await w.server.rebuildIndex();
  await settle(w);
  expect(await counts()).toEqual(right);
});

it('counts the same for a kept FreeHand fork and its living parent after the setting is turned off', async () => {
  const root = envDir('FREEHAND_SESSIONS_DIR');
  const shared = [
    { ts: FREEHAND_T0 + 1, turn: 1, kind: 'user', text: 'chart the trench', images: 0 },
    modelCall(2, 1),
    { ts: FREEHAND_T0 + 3, turn: 1, kind: 'tool_call', tool: 'bash', args: JSON.stringify({ command: 'ls' }) },
  ];
  writeFreehandSession(root, '20260801-090000-parent', shared);
  const fork = writeFreehandSession(root, '20260801-100000-fork', [...shared, modelCall(3600, 2, { input_tokens: 7, output_tokens: 3 })], { created: '2026-08-01T10:00:00+0000' });
  const counts = async (): Promise<unknown> => (await sessionsOf(w)).map((s) => [s.id, s.kept, s.totalTokens, s.toolCallCount]);
  const right = [['20260801-090000-parent', undefined, 1050, 1], ['20260801-100000-fork', true, 10, 0]];
  await settle(w);
  rmSync(dirname(dirname(fork)), { recursive: true });
  await settle(w);
  expect(await counts()).toEqual(right);
  keep(false);
  for (const step of ['turned off', 'after a rebuild', 'after a restart']) {
    if (step === 'after a rebuild') await w.server.rebuildIndex();
    if (step === 'after a restart') w = world = await start(w);
    await settle(w);
    expect([step, await counts()]).toEqual([step, right]);
  }
});

describe('the limits', () => {
  it('count the age from the deletion and not from the last activity, and 0 is no limit', async () => {
    const old = writeClaude('old');
    const aged = new Date(Date.now() - 400 * DAY);
    utimesSync(old, aged, aged);
    writeClaude('present');
    process.env.CLAUDESCOPE_KEEP_MAX_AGE_DAYS = '30';
    await settle(w);
    rmSync(old);
    await settle(w);
    expect(await keptIds(w)).toEqual(['old']);
    moveClock(29 * DAY);
    await settle(w);
    expect(await keptIds(w)).toEqual(['old']);
    process.env.CLAUDESCOPE_KEEP_MAX_AGE_DAYS = '0';
    moveClock(4000 * DAY);
    await settle(w);
    expect(await keptIds(w)).toEqual(['old']);
    process.env.CLAUDESCOPE_KEEP_MAX_AGE_DAYS = '30';
    moveClock(31 * DAY);
    await settle(w);
    expect(await sessionIds(w)).toEqual(['present']);
    expect(filesBelow(KEPT)).toEqual([keptClaude(claudePath('present'))]);
  });

  it('remove whole sessions over the size, the one first that was deleted first', async () => {
    const big = (id: string): string[] => [`${id} `.repeat(350_000 / (id.length + 1)), 'done'];
    const main = writeClaude('first-gone', big('first-gone'));
    const run = writeClaudeRun('first-gone', 'r1');
    const paths = Object.fromEntries(['alive', 'second', 'third'].map((id) => [id, writeClaude(id, big(id))]));
    // The one that was active last is the one that was deleted first.
    for (const [i, path] of [paths.third!, paths.second!, main].entries()) utimesSync(path, 1_700_000_000 + i, 1_700_000_000 + i);
    await settle(w);
    const size = (path: string): number => statSync(path).size;
    const sizes = { first: size(main) + size(run) + size(run.replace(/\.jsonl$/, '.meta.json')), second: size(paths.second!), third: size(paths.third!) };
    expect(sizes.first + sizes.second + sizes.third).toBeGreaterThan(1024 * 1024);
    for (const path of [main, paths.second!, paths.third!]) {
      rmSync(path);
      if (path === main) rmSync(join(dirname(main), 'first-gone'), { recursive: true });
      await sleep(30);
    }
    await settle(w);
    expect(await keptIds(w)).toEqual(['first-gone', 'second', 'third']);
    expect(await keptState(w)).toMatchObject({ sessions: 3, usedBytes: sizes.first + sizes.second + sizes.third });
    process.env.CLAUDESCOPE_KEEP_MAX_SIZE_MB = '1';
    await settle(w);
    expect(await sessionIds(w)).toEqual(['alive', 'second', 'third']);
    expect(await keptState(w)).toMatchObject({ sessions: 2, usedBytes: sizes.second + sizes.third });
    expect(filesBelow(KEPT)).toEqual(Object.values(paths).map(keptClaude).sort());
  });
});

describe('the limits with sessions deleted at several times', () => {
  it('remove by age only the session that was deleted longer ago', async () => {
    const [first, second] = [writeClaude('a-later'), writeClaude('b-sooner')];
    await settle(w);
    rmSync(second);
    await sleep(500);
    rmSync(first);
    await settle(w);
    expect(await keptIds(w)).toEqual(['a-later', 'b-sooner']);
    const [later, sooner] = [first, second].map((path) => statSync(keptClaude(path)).ctimeMs) as [number, number];
    expect(later).toBeGreaterThan(sooner);
    process.env.CLAUDESCOPE_KEEP_MAX_AGE_DAYS = '30';
    vi.spyOn(Date, 'now').mockReturnValue((sooner + later) / 2 + 30 * DAY);
    await settle(w);
    expect(await keptIds(w)).toEqual(['a-later']);
    expect(filesBelow(KEPT)).toEqual([keptClaude(first)]);
  });

  it.each([0, 1, 2])('remove a session that is over the size alone, and no smaller one (deleted as number %i)', async (at) => {
    const text = (size: number): string[] => ['x'.repeat(size), 'done'];
    const small = ['small-1', 'small-2'];
    const order = [...small];
    order.splice(at, 0, 'huge');
    const paths = order.map((id) => writeClaude(id, text(id === 'huge' ? 1_300_000 : 400_000)));
    await settle(w);
    for (const path of paths) {
      rmSync(path);
      await sleep(30);
    }
    await settle(w);
    expect(await keptIds(w)).toEqual(['huge', ...small]);
    process.env.CLAUDESCOPE_KEEP_MAX_SIZE_MB = '1';
    await settle(w);
    expect(await sessionIds(w)).toEqual(small);
    expect(filesBelow(KEPT)).toEqual(small.map((id) => keptClaude(claudePath(id))));
  });
});

describe('a deleted file that is left out', () => {
  const limits: [string, () => void][] = [
    ['size', () => {
      process.env.CLAUDESCOPE_KEEP_MAX_SIZE_MB = '1';
    }],
    ['age', () => {
      process.env.CLAUDESCOPE_KEEP_MAX_AGE_DAYS = '30';
      moveClock(40 * DAY);
    }],
  ];
  it.each(limits)('because only its subagent was deleted stays hidden in every pass after a restart, and is not deleted over the limit (%s)', async (_, exceed) => {
    const big = 'x'.repeat(1_300_000);
    const main = writeClaude('whole');
    await settle(w);
    const without = await shown(w);
    const run = writeClaudeRun('whole', 'r1');
    putLines(run, claudeRows('whole', [big, 'report of r1'], { isSidechain: true, agentId: 'r1' }));
    await settle(w);
    const complete = await shown(w);
    expect(complete.details.whole!.subagents.map((r) => r.agentId)).toEqual(['r1']);
    // The limit does delete a session that is as large and was deleted at the same time.
    const control = writeClaude('control', [big, 'done']);
    await settle(w);
    const files = [run, run.replace(/\.jsonl$/, '.meta.json')];
    const facts = files.map(factOf);
    for (const path of [...files, control]) rmSync(path);
    await settle(w);
    expect(await keptIds(w)).toEqual(['control']);
    exceed();
    w = world = await start(w);
    await settle(w, async (pass) => {
      const { list, details } = await shown(w);
      expect([pass, list.whole, details.whole]).toEqual([pass, without.list.whole, without.details.whole]);
      expect([pass, files.map((path) => existsSync(keptClaude(path)) && factOf(keptClaude(path)))]).toEqual([pass, facts]);
    });
    expect(await shown(w)).toEqual(without);
    process.env.CLAUDESCOPE_KEEP_MAX_SIZE_MB = '0';
    process.env.CLAUDESCOPE_KEEP_MAX_AGE_DAYS = '0';
    rmSync(main);
    await settle(w);
    expect(await shown(w)).toEqual(withKept(complete, () => true));
  });

  // The agent can write to the copy while the server does not run.
  it.each([false, true])('because a copy of it exists is not counted in any pass after a restart (the copy has grown: %s)', async (grown) => {
    const path = writeClaude('copied', ['first prompt', 'first answer']);
    await settle(w);
    const to = claudePath('copied', '-tmp-elsewhere');
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(path, to);
    rmSync(path);
    const counts = async (): Promise<unknown> => (await sessionsOf(w)).map((s) => [s.id, s.kept, s.messageCount]);
    const turns = async (): Promise<string[]> => (await detailOf(w, 'copied')).thread.map((t) => t.uuid);
    await settle(w);
    expect(await counts()).toEqual([['copied', undefined, 2]]);
    const all = claudeRows('copied', ['first prompt', 'first answer', 'second prompt', 'second answer']).slice(0, grown ? 4 : 2);
    if (grown) {
      appendFileSync(to, jsonl(all.slice(2)));
      bumpMtime(to);
    }
    w = world = await start(w);
    await settle(w, async (pass) => {
      expect([pass, await counts()]).toEqual([pass, [['copied', undefined, all.length]]]);
      expect([pass, await turns()]).toEqual([pass, all.map((r) => r.uuid)]);
    });
    rmSync(to);
    await settle(w);
    expect(await counts()).toEqual([['copied', true, all.length]]);
    expect(await turns()).toEqual(all.map((r) => r.uuid));
  });
});

describe.runIf(chmodStopsReads)('a folder below kept/ that cannot be read', () => {
  const folders: [string, (link: string) => string][] = [
    ['the folder of a transcript', dirname],
    ['the folder of the agent', () => join(KEPT, 'claude-code')],
  ];
  it.each(folders.flatMap(([name, of]) => [0o000, 0o444].map((mode) => ({ name, of, mode }))))(
    'asks for no endless passes, and the next pass once it is readable shows its sessions ($name, mode $mode)',
    async ({ of, mode }) => {
      const gone = writeClaude('gone');
      writeClaude('present');
      await settle(w);
      const before = await shown(w);
      rmSync(gone);
      await settle(w);
      lock(of(keptClaude(gone)), mode);
      await settle(w);
      expect(w.server.hasKeptWork()).toBe(false);
      expect(await sessionIds(w)).toEqual(['gone', 'present']);
      // Without the index, nothing is left to show of it.
      await w.server.rebuildIndex();
      await settle(w);
      expect(w.server.hasKeptWork()).toBe(false);
      expect(await sessionIds(w)).toEqual(['present']);
      unlock();
      await w.server.reindex();
      expect(await keptIds(w)).toEqual(['gone']);
      await settle(w);
      expect(await shown(w)).toEqual(withKept(before, ({ id }) => id === 'gone'));
    },
  );
});

describe('a settings.json that cannot be parsed', () => {
  it.each(['{ "keepDeletedSessions": tr', ''])('does not turn the setting off (%j)', async (broken) => {
    forgetKeepSettings();
    mkdirSync(dirname(SETTINGS), { recursive: true });
    writeFileSync(SETTINGS, '{"keepDeletedSessions": true}');
    const present = writeClaude('present');
    const gone = writeClaude('gone');
    await settle(w);
    rmSync(gone);
    await settle(w);
    const links = [present, gone].map(keptClaude).sort();
    expect(filesBelow(KEPT)).toEqual(links);

    writeFileSync(SETTINGS, broken);
    bumpMtime(SETTINGS);
    await settle(w);
    w = world = await start(w);
    await settle(w);
    expect(filesBelow(KEPT)).toEqual(links);
    rmSync(present);
    await settle(w);
    expect(await keptIds(w)).toEqual(['gone', 'present']);

    const other = writeClaude('other');
    writeFileSync(SETTINGS, '{"keepDeletedSessions": false}');
    bumpMtime(SETTINGS);
    await settle(w);
    expect(filesBelow(KEPT)).toEqual(links);
    expect(existsSync(other)).toBe(true);
    expect(await keptIds(w)).toEqual(['gone', 'present']);
  });
});

it.runIf(chmodStopsReads)('removes no link of a source that cannot be read while the setting is turned off', async () => {
  const path = writeClaude('unread');
  await settle(w);
  lock(envDir('CLAUDE_PROJECTS_DIR'));
  keep(false);
  await settle(w);
  expect(existsSync(keptClaude(path))).toBe(true);
  expect((await sessionsOf(w)).map((s) => [s.id, s.kept])).toEqual([['unread', undefined]]);
});

describe('DELETE /api/kept/sessions/:id', () => {
  it('deletes one kept session for good, and no other', async () => {
    const paths = ['one', 'two', 'present'].map((id) => writeClaude(id));
    writeClaudeRun('one', 'r1');
    await settle(w);
    for (const path of paths.slice(0, 2)) rmSync(path);
    rmSync(join(dirname(paths[0]!), 'one'), { recursive: true });
    await settle(w);
    const agentFiles = factsOf([paths[2]!]);
    const res = await delSession('one');
    expect([res.statusCode, res.json()]).toMatchObject([200, { enabled: true, sessions: 1 }]);
    for (const step of ['now', 'later', 'after a rebuild', 'after a restart']) {
      if (step === 'after a rebuild') await w.server.rebuildIndex();
      if (step === 'after a restart') w = world = await start(w);
      if (step !== 'now') await settle(w);
      expect([step, await sessionIds(w), await keptIds(w)]).toEqual([step, ['present', 'two'], ['two']]);
    }
    expect(filesBelow(KEPT)).toEqual(paths.slice(1).map(keptClaude).sort());
    expect(factsOf([paths[2]!])).toEqual(agentFiles);
    expect((await delSession('one')).statusCode).toBe(404);
  });

  it('answers 404 for a session that the agent still has, and for none', async () => {
    const path = writeClaude('present');
    await settle(w);
    const facts = factsOf([path, keptClaude(path)]);
    for (const id of ['present', 'unknown']) expect([id, (await delSession(id)).statusCode]).toEqual([id, 404]);
    await settle(w);
    expect(factsOf([path, keptClaude(path)])).toEqual(facts);
    expect(await sessionIds(w)).toEqual(['present']);
  });

  it('answers 409 when the transcript also holds another session, and deletes nothing', async () => {
    const path = putLines(claudePath('two-in-one'), [...claudeRows('left', ['a', 'b']), ...claudeRows('right', ['c', 'd'])]);
    await settle(w);
    rmSync(path);
    await settle(w);
    expect(await keptIds(w)).toEqual(['left', 'right']);
    for (const id of ['left', 'right']) expect([id, (await delSession(id)).statusCode]).toEqual([id, 409]);
    await settle(w);
    expect(await keptIds(w)).toEqual(['left', 'right']);
    expect((await del('/api/kept')).statusCode).toBe(200);
    expect(await sessionIds(w)).toEqual([]);
  });

  it('leaves the file of a subagent that the agent still has', async () => {
    const main = writeClaude('split');
    const run = writeClaudeRun('split', 'r1');
    await settle(w);
    const facts = factOf(run);
    rmSync(main);
    await settle(w);
    expect(await keptIds(w)).toEqual(['split']);
    expect((await delSession('split')).statusCode).toBe(200);
    await settle(w);
    expect(factOf(run)).toEqual(facts);
    expect(existsSync(keptClaude(main))).toBe(false);
    expect(await rows("SELECT uuid FROM events WHERE NOT is_sidechain")).toEqual([]);
    expect(await keptIds(w)).toEqual([]);
  });
});

it('keeps a deleted subagent of a session that the agent still has when all kept sessions are deleted', async () => {
  const main = writeClaude('whole');
  const run = writeClaudeRun('whole', 'r1');
  const gone = writeClaude('gone');
  await settle(w);
  const before = await detailOf(w, 'whole');
  rmSync(run);
  rmSync(gone);
  await settle(w);
  expect((await del('/api/kept')).statusCode).toBe(200);
  await settle(w);
  expect(await sessionIds(w)).toEqual(['whole']);
  rmSync(main);
  await settle(w);
  const { meta, thread, subagents } = await detailOf(w, 'whole');
  expect({ meta, thread, subagents }).toEqual({ meta: { ...before.meta, kept: true }, thread: before.thread, subagents: before.subagents });
});
