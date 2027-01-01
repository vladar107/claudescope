import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { deleteSummary, filesIn, localPath, summariesDb, writeSummaries } from './antigravity-summaries-fixture.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { ACME, BETA, envDir } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { writeAgentSession } from './mirror-fixture.js';
import { emptySandbox, filesBelow, forgetKeepSettings, keep, KEPT, keptState, sessionsOf, settle, start, stop, type World } from './kept-fixture.js';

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

type Row = Record<string, unknown>;
const linesOf = (path: string): Row[] => (existsSync(path) ? readFileSync(path, 'utf8') : '').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Row);
const metaOf = async (id: string) => (await sessionsOf(w)).find((s) => s.id === id);

describe('the entry of a Junie session in index.jsonl', () => {
  const root = envDir('JUNIE_SESSIONS_DIR');
  const index = join(root, 'index.jsonl');
  const kept = join(KEPT, 'junie', 'sessions', 'index.jsonl');
  const change = (id: string, to: Row): void => writeFileSync(index, jsonl(linesOf(index).map((e) => (e.sessionId === id ? { ...e, ...to } : e))));
  const last = { taskName: 'third name', projectDir: '/tmp/third', updatedAt: 3 };

  // Junie can also write the entry without writing to the transcript.
  it.each([true, false])('is kept once, and the session stays as it was shown (the transcript changes too: %s)', async (both) => {
    const path = writeAgentSession('junie', root, { sessionId: 'session-1', cwd: '/tmp/first', prompt: 'first name' });
    writeAgentSession('junie', root, { sessionId: 'session-2', cwd: '/tmp/second', prompt: 'the other' });
    await settle(w);
    for (const entry of [{ updatedAt: 1 }, { taskName: 'second name', updatedAt: 2 }, last]) {
      change('session-1', entry);
      if (both) {
        appendFileSync(path, jsonl([{ kind: 'UserPromptEvent', prompt: `next ${String(entry.updatedAt)}` }]));
        bumpMtime(path);
      }
      await settle(w);
    }
    const size = statSync(path).size;
    const entry = linesOf(index).find((e) => e.sessionId === 'session-1');
    const before = await metaOf('session-1');
    if (both) expect(before).toMatchObject({ title: 'third name', projectDisplayName: 'third' });
    rmSync(dirname(path), { recursive: true });
    writeFileSync(index, jsonl(linesOf(index).filter((e) => e.sessionId !== 'session-1')));
    for (const step of ['deleted', 'after a rebuild']) {
      if (step === 'after a rebuild') await w.server.rebuildIndex();
      await settle(w);
      const records = linesOf(kept).filter((e) => e.sessionId === 'session-1');
      expect([step, records.length]).toEqual([step, 1]);
      if (both) expect([step, records]).toEqual([step, [entry]]);
      expect([step, await metaOf('session-1')]).toEqual([step, { ...before, kept: true }]);
      expect([step, await keptState(w)]).toMatchObject([step, { sessions: 1, usedBytes: size }]);
    }
  });

  it('stays when those of other sessions are written later, and goes with its session', async () => {
    const first = writeAgentSession('junie', root, { sessionId: 'session-1', cwd: '/tmp/first', prompt: 'first name' });
    const second = writeAgentSession('junie', root, { sessionId: 'session-2', cwd: '/tmp/second', prompt: 'second name' });
    await settle(w);
    rmSync(dirname(first), { recursive: true });
    writeFileSync(index, jsonl(linesOf(index).filter((e) => e.sessionId !== 'session-1')));
    change('session-2', { taskName: 'renamed', updatedAt: 9 });
    bumpMtime(second);
    await settle(w);
    expect(linesOf(kept).map((e) => [e.sessionId, e.taskName]).sort()).toEqual([['session-1', 'first name'], ['session-2', 'renamed']]);
    expect(await metaOf('session-1')).toMatchObject({ kept: true, title: 'first name', projectDisplayName: 'first' });
    expect((await w.app.inject({ method: 'DELETE', url: '/api/kept/sessions/session-1' })).statusCode).toBe(200);
    expect(linesOf(kept).map((e) => e.sessionId)).toEqual(['session-2']);
  });
});

it('keeps all lines of an Antigravity conversation in history.jsonl, and only once', async () => {
  const root = envDir('ANTIGRAVITY_CLI_DIR');
  const history = join(root, 'history.jsonl');
  const kept = join(KEPT, 'antigravity', 'cli', 'history.jsonl');
  const ids = ['11111111-0000-4000-8000-000000000000', '22222222-0000-4000-8000-000000000000'] as const;
  const paths = ids.map((sessionId) => writeAgentSession('antigravity', root, { sessionId, cwd: '/tmp/dived' }));
  await settle(w);
  for (const n of [1, 2, 3]) {
    for (const [i, conversationId] of ids.entries()) {
      appendFileSync(history, jsonl([{ display: `prompt ${n}`, timestamp: n, workspace: '/tmp/dived', conversationId }]));
      bumpMtime(paths[i]!);
    }
    await settle(w);
  }
  const linesIn = (path: string, id: string): Row[] => linesOf(path).filter((e) => e.conversationId === id);
  const all = ids.map((id) => linesIn(history, id));
  expect(all.map((lines) => lines.length)).toEqual([4, 4]);
  rmSync(join(root, 'brain', ids[0]), { recursive: true });
  writeFileSync(history, jsonl(all[1]!));
  bumpMtime(paths[1]!);
  await settle(w);
  expect(ids.map((id) => linesIn(kept, id))).toEqual(all);
  expect(await metaOf(ids[0])).toMatchObject({ kept: true, projectDisplayName: 'dived' });
  expect(await keptState(w)).toMatchObject({ sessions: 1 });
  expect(filesBelow(join(KEPT, 'antigravity')).length).toBe(3);
});

describe('the title and the project that only the database of the Antigravity app has', () => {
  const root = envDir('ANTIGRAVITY_DIR');
  const kept = join(KEPT, 'antigravity', 'app', 'conversation_summaries.jsonl');
  const [GONE, ALIVE, UNLINKED] = ['1', '2', '3'].map((n) => `${n.repeat(8)}-0000-4000-8000-000000000000`) as [string, string, string];
  const text = (id: string): string => `the text that the app keeps of ${id}`;
  const rowOf = (id: string, title: string, folder = ACME) => ({ id, title, workspace: [folder], content: text(id) });
  const shownAs = (title: string, folder = ACME) => ({ title, projectDisplayName: basename(localPath(folder)) });

  function converse(id: string): string {
    const path = writeAgentSession('antigravity', root, { sessionId: id, prompt: `first message of ${id}` });
    rmSync(join(root, 'history.jsonl'));
    return path;
  }
  /** Passes that may neither write to a file of the app nor take its database. */
  async function pass(): Promise<void> {
    const before = filesIn(root);
    await settle(w);
    expect(filesIn(root)).toEqual(before);
    const db = existsSync(summariesDb(root)) ? statSync(summariesDb(root)) : undefined;
    if (db) expect(db.nlink).toBe(1);
    for (const file of filesBelow(KEPT)) {
      expect(basename(file)).not.toContain('conversation_summaries.db');
      expect([file, readFileSync(file, 'latin1').includes('the text that the app keeps')]).toEqual([file, false]);
    }
  }
  const recordsIn = (path: string): unknown[] => linesOf(path).map((r) => [r.conversationId, r.title, r.workspace]).sort();

  const deletions = (['its row', 'the whole database'] as const).flatMap((what) =>
    (['in the same pass', 'a pass before the folder', 'a pass after the folder'] as const).map((when) => ({ what, when })),
  );
  it.each(deletions)('stay when the agent deletes the conversation folder and $what, $when', async ({ what, when }) => {
    for (const id of [GONE, ALIVE]) converse(id);
    writeSummaries(root, [rowOf(GONE, 'Of the deleted'), rowOf(ALIVE, 'Of the other', BETA), rowOf(UNLINKED, 'Without a transcript')]);
    await pass();
    const before = await metaOf(GONE);
    expect(before).toMatchObject(shownAs('Of the deleted'));
    const records = [[GONE, 'Of the deleted', localPath(ACME)], [ALIVE, 'Of the other', localPath(BETA)]];
    expect(recordsIn(kept)).toEqual(records);

    const deleteFolder = (): void => rmSync(join(root, 'brain', GONE), { recursive: true });
    const deleteRecord = (): void => (what === 'its row' ? deleteSummary(root, GONE) : rmSync(summariesDb(root)));
    const [first, second] = when === 'a pass before the folder' ? [deleteRecord, deleteFolder] : [deleteFolder, deleteRecord];
    first();
    if (when !== 'in the same pass') await pass();
    second();
    for (const step of ['deleted', 'after a rebuild', 'after a restart']) {
      if (step === 'after a rebuild') await w.server.rebuildIndex();
      if (step === 'after a restart') w = world = await start(w);
      await pass();
      expect([step, await metaOf(GONE)]).toEqual([step, { ...before, kept: true }]);
      expect([step, recordsIn(kept)]).toEqual([step, records]);
    }
    expect((await w.app.inject({ method: 'DELETE', url: `/api/kept/sessions/${GONE}` })).statusCode).toBe(200);
    expect(recordsIn(kept)).toEqual(records.slice(1));
  });

  it.each([false, true])('are kept as they were last when they change without the transcript (indexed before the setting was on: %s)', async (indexed) => {
    const path = converse(GONE);
    writeSummaries(root, [rowOf(GONE, 'The first title')]);
    if (indexed) keep(false);
    await pass();
    keep(true);
    await pass();
    expect(recordsIn(kept)).toEqual([[GONE, 'The first title', localPath(ACME)]]);
    const transcript = readFileSync(path);
    writeSummaries(root, [rowOf(GONE, 'The second title')]);
    await pass();
    writeSummaries(root, [rowOf(GONE, 'The last title', BETA)]);
    await pass();
    expect(await metaOf(GONE)).toMatchObject(shownAs('The last title', BETA));
    expect(readFileSync(path)).toEqual(transcript);

    rmSync(join(root, 'brain', GONE), { recursive: true });
    deleteSummary(root, GONE);
    for (const step of ['deleted', 'after a rebuild']) {
      if (step === 'after a rebuild') await w.server.rebuildIndex();
      await pass();
      expect([step, await metaOf(GONE)]).toMatchObject([step, { kept: true, ...shownAs('The last title', BETA) }]);
      expect([step, recordsIn(kept)]).toEqual([step, [[GONE, 'The last title', localPath(BETA)]]]);
    }
  });
});
