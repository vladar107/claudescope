import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FREEHAND_T0, modelCall, writeFreehandSession } from './freehand-fixture.js';
import { writeFreehand } from './golden-fixtures/freehand.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { envDir } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { rows } from './mirror-fixture.js';
import { chmodStopsReads, indexedOf, lock, passOf, settle, startServer, unlock, type Indexed, type Server } from './unreadable-fixture.js';

sandboxUser();
let server: Server = await startServer();
const pass = (): Promise<{ reindexed: number; failed: number }> => passOf(server);

const PARENT = '20260722-100000-main01';
const FORK = '20260722-120000-fork01';
const parentDir = join(envDir('FREEHAND_SESSIONS_DIR'), PARENT);
const forkPath = join(envDir('FREEHAND_SESSIONS_DIR'), FORK, 'log', 'journal.jsonl');

let right: Indexed;
let journal: Buffer;

/** What keeps the copied records of the fork from being counted twice. */
const marksOfFork = (id = FORK): Promise<Record<string, unknown>[]> =>
  rows(`SELECT uuid, forked_from_session_id, usage_canonical, message_id, input_tokens::INT AS input, output_tokens::INT AS output
        FROM events WHERE session_id = '${id}' ORDER BY uuid`);
const usageOf = (id: string): Promise<Record<string, unknown>[]> =>
  rows(`SELECT input_tokens::INT AS input, output_tokens::INT AS output, total_cost_usd FROM sessions WHERE id = '${id}'`);

beforeAll(async () => {
  writeFreehand();
  await pass();
  right = await indexedOf('freehand');
  journal = readFileSync(forkPath);
});
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  writeFileSync(forkPath, journal);
  bumpMtime(forkPath);
  await pass();
  expect(await indexedOf('freehand')).toEqual(right);
});
afterEach(() => {
  unlock();
  vi.restoreAllMocks();
});
afterAll(() => server.closeConnection());

it('marks what the fork copied, and nothing else', async () => {
  const marks = await marksOfFork();
  expect(new Set(marks.map((m) => m.forked_from_session_id))).toEqual(new Set([PARENT, null]));
});

describe.skipIf(!chmodStopsReads)('a FreeHand fork whose parent cannot be read', () => {
  const cases = [
    ['session folder', parentDir],
    ['log folder', join(parentDir, 'log')],
    ['journal', join(parentDir, 'log', 'journal.jsonl')],
  ].flatMap(([part, path]) => [false, true].map((restart) => ({ part, path: path!, restart })));

  it.each(cases)('keeps its marks when it is read again, and the index is right afterwards ($part, after a restart: $restart)', async ({ path, restart }) => {
    const before = { marks: await marksOfFork(), fork: await usageOf(FORK), parent: await usageOf(PARENT) };
    lock(path);
    if (restart) server = await startServer(server);
    for (let i = 0; i < 2; i++) {
      bumpMtime(forkPath);
      expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
      expect({ marks: await marksOfFork(), fork: await usageOf(FORK), parent: await usageOf(PARENT) }).toEqual(before);
    }
    unlock();
    await pass();
    expect(await indexedOf('freehand')).toEqual(right);
  });

  it.each(cases)('does not mark the records that it gets meanwhile ($part, after a restart: $restart)', async ({ path, restart }) => {
    const before = await marksOfFork();
    lock(path);
    if (restart) server = await startServer(server);
    const later = Date.parse('2026-07-22T13:00:00.000Z') / 1000 - FREEHAND_T0;
    appendFileSync(forkPath, jsonl([
      { ts: FREEHAND_T0 + later, turn: 3, kind: 'user', text: 'and the docs', images: 0 },
      modelCall(later + 1, 9),
      { ts: FREEHAND_T0 + later + 2, turn: 3, kind: 'assistant', text: 'Docs in.' },
    ]));
    bumpMtime(forkPath);
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    const during = await marksOfFork();
    const known = new Set(before.map((m) => m.uuid));
    expect(during.filter((m) => known.has(m.uuid))).toEqual(before);
    const added = during.filter((m) => !known.has(m.uuid));
    expect(added.length).toBeGreaterThan(0);
    expect(added.map((m) => [m.forked_from_session_id, m.usage_canonical])).toEqual(added.map(() => [null, true]));
    unlock();
    await pass();
    expect(await marksOfFork()).toEqual(during);
  });

  // Its prompt is in task.md and not in the journal, so its first row is not a copied one.
  it('keeps its marks when it is a headless one', async () => {
    const root = envDir('FREEHAND_SESSIONS_DIR');
    const shared = [modelCall(1, 1), { ts: FREEHAND_T0 + 2, turn: 1, kind: 'assistant', text: 'Charted.' }];
    const parent = writeFreehandSession(root, 'headless-1', shared, { task: 'chart the trench' });
    const fork = writeFreehandSession(
      root, 'headless-2',
      [...shared, modelCall(7200, 2), { ts: FREEHAND_T0 + 7201, turn: 2, kind: 'assistant', text: 'Charted more.' }],
      { task: 'chart more', created: '2026-08-01T10:00:00+0000' },
    );
    try {
      await pass();
      const before = await marksOfFork('headless-2');
      expect(before.map((m) => m.forked_from_session_id)).toEqual([null, 'headless-1', null]);
      lock(parent);
      bumpMtime(fork);
      expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
      expect(await marksOfFork('headless-2')).toEqual(before);
    } finally {
      unlock();
      for (const path of [parent, fork]) rmSync(dirname(dirname(path)), { recursive: true });
    }
  });
});

describe.skipIf(!chmodStopsReads)('the tool output that a FreeHand fork copied from a parent that cannot be read', () => {
  const complete = ['sh: poetry: command not found\n[exit 127, 0.5s]'];
  const statusOnly = ['[exit 127, 0.5s]'];
  const outputs = join(parentDir, 'log', 'outputs');
  const errorsOfFork = async (): Promise<unknown[]> =>
    (await rows(`SELECT tool_error_text FROM events WHERE session_id = '${FORK}' AND tool_error_text IS NOT NULL`)).map((r) => r.tool_error_text);
  /** Unlike `pass`, it leaves the delay of a retry as it is. */
  const nextPass = async (): Promise<{ reindexed: number; failed: number }> => {
    const { reindexed, failed } = await server.reindex();
    return { reindexed, failed };
  };
  const expectIdle = async (): Promise<void> => {
    for (let i = 0; i < 2; i++) expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
  };

  const cases = [
    ['session folder', parentDir],
    ['log folder', join(parentDir, 'log')],
    ['outputs folder', outputs],
    ['output file', join(outputs, 't2.txt')],
  ].flatMap(([part, path]) =>
    ['no restart', 'a restart before it is readable', 'a restart after it is readable'].map((restart) => ({ part, path: path!, restart })),
  );

  it.each(cases)('is in the index once the parent can be read, without a change of the fork ($part, $restart)', async ({ path, restart }) => {
    expect(await errorsOfFork()).toEqual(complete);
    const marks = await marksOfFork();
    lock(path);
    bumpMtime(forkPath);
    expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await errorsOfFork()).toEqual(statusOnly);
    expect(await marksOfFork()).toEqual(marks);
    await expectIdle();
    if (restart === 'a restart before it is readable') {
      server = await startServer(server);
      await settle(server);
      expect(await errorsOfFork()).toEqual(statusOnly);
      await expectIdle();
    }

    unlock();
    if (restart === 'a restart after it is readable') {
      server = await startServer(server);
      await settle(server);
    } else {
      expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    }
    expect(await errorsOfFork()).toEqual(complete);
    expect(await indexedOf('freehand')).toEqual(right);
    await expectIdle();
  });

  it('does not keep a new fork out of the index', async () => {
    const forkDir = dirname(dirname(forkPath));
    const aside = join(dirname(envDir('FREEHAND_SESSIONS_DIR')), 'fork-aside');
    renameSync(forkDir, aside);
    try {
      await pass();
      expect(await errorsOfFork()).toEqual([]);
      lock(outputs);
    } finally {
      renameSync(aside, forkDir);
    }
    expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await errorsOfFork()).toEqual(statusOnly);
    await expectIdle();
    unlock();
    expect(await nextPass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await errorsOfFork()).toEqual(complete);
    expect(await indexedOf('freehand')).toEqual(right);
  });
});
