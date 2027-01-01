import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { KeptResponse } from '@claudescope/shared';
import { DuckDBConnection } from '@duckdb/node-api';
import { sandboxUser } from './golden-fixtures/index.js';
import { envDir, PNG_BASE64, putLines } from './golden-fixtures/shared.js';
import {
  claudePath, claudeRows, detailOf, emptySandbox, factOf, factsOf, forgetKeepSettings, keep, keptClaude, keptIds, keptState, sessionIds, settle, shown, start, stop,
  turnsOf, withKept, writeClaude, writeClaudeRun, type Shown, type World,
} from './kept-fixture.js';

vi.setConfig({ testTimeout: 60_000 });

sandboxUser();
let world: World | undefined;
let w: World;

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (world) await stop(world);
  emptySandbox();
  keep(true);
  w = world = await start();
});
afterEach(() => {
  forgetKeepSettings();
  vi.restoreAllMocks();
});
afterAll(async () => {
  if (world) await stop(world);
});

const TEXTS = ['prompt 0', 'answer 1', 'prompt 2', 'answer 3', 'prompt 4', 'answer 5'];
const ROWS = claudeRows('parted', TEXTS);

/** The session `parted` in two transcripts, each with a part of its main thread. */
const layouts: [string, () => [string, string]][] = [
  ['in two project folders', () => [
    putLines(claudePath('parted'), ROWS.slice(0, 4)),
    putLines(claudePath('parted', '-tmp-later'), ROWS.slice(4)),
  ]],
  ['in a second file that repeats some of its rows', () => [
    putLines(claudePath('parted'), ROWS.slice(0, 4)),
    putLines(claudePath('parted2'), ROWS.slice(2)),
  ]],
  ['in a second file that has another session too', () => [
    putLines(claudePath('parted'), ROWS.slice(0, 4)),
    putLines(claudePath('other'), [...claudeRows('other', ['its own prompt', 'its own answer']), ...ROWS.slice(2)]),
  ]],
];
const cases = layouts.flatMap(([layout, write]) => [0, 1].map((n) => ({ layout, write, n })));

describe('turning the setting off', () => {
  // The pass that sees the deletion can be the one that sees the change of the setting.
  it.each([false, true])('leaves the link of a subagent whose file was deleted alone (in the same pass: %s)', async (atOnce) => {
    const main = writeClaude('whole');
    const run = writeClaudeRun('whole', 'r1');
    await settle(w);
    const before = await shown(w);
    const meta = run.replace(/\.jsonl$/, '.meta.json');
    const facts = [run, meta].map(factOf);
    for (const path of [run, meta]) rmSync(path);
    if (!atOnce) await settle(w);
    keep(false);
    for (const step of ['turned off', 'after a restart', 'after a rebuild']) {
      if (step === 'after a restart') w = world = await start(w);
      if (step === 'after a rebuild') await w.server.rebuildIndex();
      await settle(w);
      expect([step, [run, meta].map((path) => existsSync(keptClaude(path)) && factOf(keptClaude(path)))]).toEqual([step, facts]);
      expect(await keptIds(w)).toEqual([]);
    }
    keep(true);
    await settle(w);
    rmSync(main);
    await settle(w);
    expect(await shown(w)).toEqual(withKept(before, () => true));
  });

  it.each(cases.flatMap((c) => [false, true].map((atOnce) => ({ ...c, atOnce }))))(
    'leaves the link of a deleted transcript whose session the agent still has in part ($layout, file $n, in the same pass: $atOnce)',
    async ({ write, n, atOnce }) => {
      const deleted = write()[n]!;
      await settle(w);
      const facts = factOf(deleted);
      rmSync(deleted);
      if (!atOnce) await settle(w);
      keep(false);
      for (const step of ['turned off', 'after a restart', 'after a rebuild']) {
        if (step === 'after a restart') w = world = await start(w);
        if (step === 'after a rebuild') await w.server.rebuildIndex();
        await settle(w);
        expect([step, existsSync(keptClaude(deleted)) && factOf(keptClaude(deleted))]).toEqual([step, facts]);
      }
    },
  );
});

/** Without the order of the messages, which has a test of its own. */
function anyOrder(all: Shown): Shown {
  const byUuid = (a: { uuid: string }, b: { uuid: string }): number => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0);
  const details = Object.entries(all.details).map(([id, d]) => [id, { ...d, thread: [...d.thread].sort(byUuid) }] as const);
  return { ...all, details: Object.fromEntries(details) };
}

describe('a session whose main thread is in two transcripts', () => {
  it.each(cases)('keeps the order of its messages when one is deleted ($layout, file $n)', async ({ write, n }) => {
    const paths = write();
    await settle(w);
    const before = turnsOf(await detailOf(w, 'parted'));
    rmSync(paths[n]!);
    await settle(w);
    expect(turnsOf(await detailOf(w, 'parted'))).toEqual(before);
  });

  it.each(cases)('shows all messages as one that the agent still has when one is deleted ($layout, file $n)', async ({ write, n }) => {
    const paths = write();
    await settle(w);
    const before = await shown(w);
    // The page of a session has the transcripts that are mostly its own.
    const own = before.list.other ? ROWS.slice(0, 4) : ROWS;
    expect(new Set(before.details.parted!.thread.map((t) => t.uuid))).toEqual(new Set(own.map((r) => r.uuid)));
    const deleted = paths[n]!;
    const facts = factOf(deleted);
    const other = factsOf([paths[1 - n]!]);
    // The second file is the only one with the other session.
    const isKept = ({ id }: { id: string }): boolean => id === 'other' && n === 1;
    rmSync(deleted);
    for (const step of ['deleted', 'after a rebuild', 'after a restart', 'after deleting all kept sessions']) {
      if (step === 'after a rebuild') await w.server.rebuildIndex();
      if (step === 'after a restart') w = world = await start(w);
      if (step === 'after deleting all kept sessions') {
        expect((await w.app.inject({ method: 'DELETE', url: '/api/kept/sessions/parted' })).statusCode).toBe(404);
        expect((await w.app.inject({ method: 'DELETE', url: '/api/kept' })).statusCode).toBe(200);
      }
      await settle(w);
      expect([step, anyOrder(await shown(w))]).toEqual([step, anyOrder(withKept(before, isKept))]);
      expect([step, factOf(keptClaude(deleted)), factsOf(Object.keys(other))]).toEqual([step, facts, other]);
    }
    rmSync(paths[1 - n]!);
    await settle(w);
    expect(anyOrder(await shown(w))).toEqual(anyOrder(withKept(before, () => true)));
  });
});

// pi names its messages by their place, so those of both files have the same ids.
it.each(['one', 'two'])('shows what only the shorter of two pi files with the same name had after it is deleted (in folder %s)', async (shorter) => {
  const message = (sec: number, role: string, text: string): Record<string, unknown> => ({
    type: 'message', id: `m${sec}`, timestamp: new Date(Date.UTC(2026, 6, 1, 10, 0, sec)).toISOString(),
    message: {
      role, content: [{ type: 'text', text }],
      ...(role === 'assistant' && { model: 'gpt-5.4-mini', provider: 'openai', usage: { input: 100, output: sec, cacheRead: 0, cacheWrite: 0 } }),
    },
  });
  const same = [
    { type: 'session', version: 3, id: 'branched', timestamp: '2026-07-01T10:00:00.000Z', cwd: '/tmp/keptproj' },
    message(1, 'user', 'the shared prompt'),
  ];
  const own = {
    short: [message(2, 'assistant', 'only in the shorter file')],
    long: [message(3, 'assistant', 'only in the longer file'), message(4, 'user', 'asked later'), message(5, 'assistant', 'answered later')],
  };
  const pathIn = (folder: string): string => join(envDir('PI_SESSIONS_DIR'), `--tmp-${folder}--`, '2026-07-01T10-00-00-000Z_branched.jsonl');
  const short = putLines(pathIn(shorter), [...same, ...own.short]);
  putLines(pathIn(shorter === 'one' ? 'two' : 'one'), [...same, ...own.long]);
  await settle(w);
  const before = await shown(w);
  const texts = ['the shared prompt', 'only in the shorter file', 'only in the longer file', 'asked later', 'answered later'];
  const missing = ({ details }: Shown): string[] => texts.filter((text) => !JSON.stringify(details.branched!.thread).includes(text));
  expect(missing(before)).toEqual([]);
  rmSync(short);
  for (const step of ['deleted', 'after a rebuild', 'after a restart']) {
    if (step === 'after a rebuild') await w.server.rebuildIndex();
    if (step === 'after a restart') w = world = await start(w);
    await settle(w);
    const after = await shown(w);
    expect([step, missing(after)]).toEqual([step, []]);
    expect([step, after]).toEqual([step, before]);
  }
});

it('still counts a session that DELETE /api/kept cannot delete, as its transcript has rows of one that the agent still has', async () => {
  putLines(claudePath('parted'), ROWS.slice(0, 4));
  const shared = putLines(claudePath('other'), [...claudeRows('other', ['its own prompt', 'its own answer']), ...ROWS.slice(4)]);
  const gone = writeClaude('gone');
  await settle(w);
  const facts = factOf(shared);
  const size = statSync(shared).size;
  for (const path of [shared, gone]) rmSync(path);
  await settle(w);
  expect(await keptIds(w)).toEqual(['gone', 'other']);
  const res = await w.app.inject({ method: 'DELETE', url: '/api/kept' });
  expect([res.statusCode, res.json<KeptResponse>()]).toMatchObject([200, { sessions: 1, usedBytes: size }]);
  await settle(w);
  expect(await keptState(w)).toMatchObject({ sessions: 1, usedBytes: size });
  expect([await sessionIds(w), await keptIds(w)]).toEqual([['other', 'parted'], ['other']]);
  expect(factOf(keptClaude(shared))).toEqual(facts);
  expect(existsSync(keptClaude(gone))).toBe(false);
});

describe('between the deletion and the end of the next pass', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_BASE64 } };
  const withImage = (rows: Record<string, unknown>[]): Record<string, unknown>[] => [
    { ...rows[0]!, message: { role: 'user', content: [{ type: 'text', text: 'look' }, image] } },
    ...rows.slice(1),
  ];

  /** What the session page, the thread of its subagent and the images of both show. */
  async function content(): Promise<unknown> {
    const inject = (url: string) => w.app.inject({ method: 'GET', url });
    const runsOf = async (query: string): Promise<unknown> => {
      const res = await inject(`/api/sessions/pictured/subagents?${query}`);
      const body = res.json() as { runs?: { agentId: string; thread: { uuid: string }[] }[] };
      return [res.statusCode, body.runs?.map((r) => [r.agentId, r.thread.map((t) => t.uuid)])];
    };
    const imageAt = async (path: string): Promise<unknown> => {
      const res = await inject(`/api/sessions/pictured/images/${path}`);
      return [res.statusCode, res.statusCode === 200 && res.rawPayload.toString('base64') === PNG_BASE64];
    };
    return {
      page: turnsOf(await detailOf(w, 'pictured')),
      byId: await runsOf('ids=r1'),
      byTurn: await runsOf('turn=pictured-r1-1'),
      image: await imageAt('pictured-main-0/1'),
      imageOfRun: await imageAt('pictured-r1-0/1?agent=r1'),
    };
  }
  const right = {
    page: { main: ['pictured-main-0', 'pictured-main-1'], runs: { r1: ['pictured-r1-0', 'pictured-r1-1'] } },
    byId: [200, [['r1', ['pictured-r1-0', 'pictured-r1-1']]]],
    byTurn: [200, [['r1', ['pictured-r1-0', 'pictured-r1-1']]]],
    image: [200, true],
    imageOfRun: [200, true],
  };

  it('the page, the subagent and the images keep their content', async () => {
    const main = putLines(claudePath('pictured'), withImage(claudeRows('pictured', ['', 'seen'])));
    const run = writeClaudeRun('pictured', 'r1');
    putLines(run, withImage(claudeRows('pictured', ['', 'seen too'], { isSidechain: true, agentId: 'r1' })));
    await settle(w);
    // A new process, which has no image in its memory.
    w = world = await start(w);
    await settle(w);
    rmSync(main);
    rmSync(join(dirname(main), 'pictured'), { recursive: true });
    expect(await content()).toEqual(right);

    // Before each write of the pass, as a request can come at any of them.
    const write = DuckDBConnection.prototype.run;
    const seen: { before: string; content: unknown }[] = [];
    let looking = false;
    const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(async function (this: DuckDBConnection, sql, ...rest) {
      if (!looking && /\b(files|events|sessions)\b/.test(sql)) {
        looking = true;
        try {
          seen.push({ before: sql.trim().replace(/\s+/g, ' ').slice(0, 120), content: await content() });
        } catch (err) {
          // The row of every session that changed is missing while it is written again.
          if (!/^\s*INSERT INTO sessions\b/.test(sql)) seen.push({ before: sql.trim().replace(/\s+/g, ' ').slice(0, 120), content: String(err) });
        } finally {
          looking = false;
        }
      }
      return write.call(this, sql, ...rest);
    });
    await w.server.reindex();
    spy.mockRestore();
    expect(seen.length).toBeGreaterThan(3);
    expect(seen).toEqual(seen.map(({ before }) => ({ before, content: right })));
    expect(await content()).toEqual(right);
    expect(await sessionIds(w)).toEqual(['pictured']);
    expect(await keptIds(w)).toEqual(['pictured']);
  });
});
