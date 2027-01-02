import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { githubToken } from '../../shared/test/fake-secrets.js';
import { archiveDirOf, archiveRollout, archivedPath, storedAt, treeOf, unarchiveRollout } from './archived-rollout-fixture.js';
import { compressRollout, packedPath, rolloutsIn, zst } from './compressed-rollout-fixture.js';
import { codexId, writeCodex } from './golden-fixtures/codex.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { ACME, clock, envDir, putLines } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { detailOf, emptySandbox, sessionIds, settle, shown, start, stop, type World } from './kept-fixture.js';
import { rows } from './mirror-fixture.js';
import { chmodStopsReads, indexedOf, lock, passOf, unlock } from './unreadable-fixture.js';

vi.setConfig({ testTimeout: 120_000 });
sandboxUser();
let w: World | undefined;

type Rec = Record<string, unknown>;
const sessionsDir = envDir('CODEX_SESSIONS_DIR');
const codexHome = dirname(sessionsDir);
const at = clock('2026-07-01T10:00:00.000Z');

const said = (role: 'user' | 'assistant', text: string): Rec => ({
  type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
function rollout(n: number, meta: Rec, ...texts: string[]): string {
  const id = codexId(n);
  const path = putLines(
    join(sessionsDir, '2026', '07', '01', `rollout-2026-07-01T10-00-00-${id}.jsonl`),
    [
      { type: 'session_meta', payload: { id, cwd: ACME, model_provider: 'openai', ...meta } },
      { type: 'turn_context', payload: { model: 'gpt-5.4', cwd: ACME } },
      ...texts.map((text, i) => said(i % 2 === 0 ? 'user' : 'assistant', text)),
      { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 } } } },
    ].map((r, i) => ({ timestamp: at(i), ...r })),
  );
  bumpMtime(path);
  return path;
}
const session = (n: number): string => rollout(n, {}, 'first question', 'done');
const textsOf = async (path: string): Promise<unknown[]> =>
  (await rows(`SELECT text_content FROM events WHERE file_path = '${path}' AND text_content <> '' ORDER BY ts, uuid`)).map((r) => r.text_content);

const PARENT = codexId(100);
const CHILD = codexId(150);
const GUARDIAN = codexId(160);
const NESTED = codexId(170);
/** The golden sessions have a run, a guardian review, a fork, edits and stored names. */
function writeWorld(): string[] {
  writeCodex();
  const spawn = { parent_thread_id: CHILD, depth: 2, agent_role: 'explorer' };
  rollout(170, { thread_source: 'subagent', source: { subagent: { thread_spawn: spawn } } }, 'Map the deepest cave.', 'It is dark.');
  rollout(300, {}, `use ${githubToken()}`, 'done');
  const paths = rolloutsIn(sessionsDir);
  paths.forEach(bumpMtime);
  return paths;
}

/** Without the resume command, the only thing that archiving changes. */
async function everythingShown(world: World): Promise<unknown> {
  const { list, details, projects } = await shown(world);
  const pages = Object.fromEntries(Object.entries(details).map(([id, { resume: _, ...page }]) => [id, page]));
  return { list, pages, projects, index: await indexedOf('codex'), secrets: await rows('SELECT * FROM secret_findings ORDER BY ALL') };
}
async function fromScratch(world: World): Promise<World> {
  await world.server.closeConnection();
  world.server.discardDbFiles();
  rmSync(join(envDir('CLAUDESCOPE_HOME'), 'cache'), { recursive: true });
  w = await start(world);
  await settle(w);
  return w;
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  if (w) await stop(w);
  emptySandbox();
  w = await start();
});
afterEach(() => {
  unlock();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(async () => {
  if (w) await stop(w);
});

it.each([['plain', false], ['compressed', true]])('%s rollouts stay the same sessions when they are archived and brought back', async (_, compressed) => {
  let world = w!;
  const paths = writeWorld();
  await settle(world);
  const before = await everythingShown(world);
  expect(await sessionIds(world)).toEqual([PARENT, codexId(200), codexId(300), 'codex-no-model']);
  const { subagents } = await detailOf(world, PARENT);
  expect(subagents.map((s) => s.agentId).sort()).toEqual([CHILD, NESTED]);
  expect(await rows(`SELECT DISTINCT session_id FROM events WHERE file_path LIKE '%${GUARDIAN}.jsonl'`)).toEqual([{ session_id: PARENT }]);
  expect(await rows('SELECT * FROM secret_findings')).toHaveLength(1);
  expect((await indexedOf('codex')).edits.length).toBeGreaterThan(0);

  let removed = 0;
  world.server.setPassListener((pass) => (removed += pass.removed));
  if (compressed) for (const path of paths) compressRollout(path);
  paths.forEach(archiveRollout);
  expect(rolloutsIn(sessionsDir)).toEqual([]);
  let tree = treeOf(codexHome);
  await settle(world);
  expect(await everythingShown(world)).toEqual(before);
  expect(removed).toBe(0);

  world = await fromScratch(world);
  expect(await everythingShown(world)).toEqual(before);
  expect(treeOf(codexHome)).toEqual(tree);

  world.server.setPassListener((pass) => (removed += pass.removed));
  paths.forEach(unarchiveRollout);
  tree = treeOf(codexHome);
  await settle(world);
  expect(await everythingShown(world)).toEqual(before);
  expect(removed).toBe(0);
  expect(treeOf(codexHome)).toEqual(tree);
});

it.each([['a subagent', CHILD], ['a nested subagent', NESTED], ['a guardian review', GUARDIAN], ['the parent', PARENT]])(
  '%s that is archived alone stays in its session',
  async (_, id) => {
    const path = writeWorld().find((p) => p.endsWith(`${id}.jsonl`))!;
    await settle(w!);
    const before = await everythingShown(w!);
    archiveRollout(path);
    await settle(w!);
    expect(await everythingShown(w!)).toEqual(before);
    expect(await everythingShown(await fromScratch(w!))).toEqual(before);
  },
);

describe('a rollout that is in both folders', () => {
  const LATER = ['first question', 'done', 'later question'];
  /** The one in the archive is older, and has the other form. */
  function inBoth(compressed: boolean): string {
    const path = session(1);
    const old = readFileSync(path);
    archiveRollout(path);
    writeFileSync(path, old);
    appendFileSync(path, jsonl([{ timestamp: at(60), ...said('user', 'later question') }]));
    bumpMtime(path);
    if (compressed) {
      compressRollout(path);
    } else {
      writeFileSync(packedPath(archivedPath(path)), zst(old));
      rmSync(archivedPath(path));
    }
    return path;
  }

  it.each([['plain', false], ['compressed', true]])('counts once, from the %s one in sessions/', async (_, compressed) => {
    const path = inBoth(compressed);
    await settle(w!);
    expect(await rows('SELECT path FROM files')).toEqual([{ path }]);
    expect(await textsOf(path)).toEqual(LATER);
    expect(await rows('SELECT id, input_tokens::INT AS input FROM sessions')).toEqual([{ id: codexId(1), input: 100 }]);
    expect(JSON.stringify((await detailOf(w!, codexId(1))).thread)).toContain('later question');
  });

  it('is resumed as the one in sessions/', async () => {
    inBoth(false);
    await settle(w!);
    expect((await detailOf(w!, codexId(1))).resume?.resumeCommand).toBe(`cd ${ACME} && codex resume ${codexId(1)}`);
  });
});

it.each([['', ''], [' with a trailing slash', '/']])('each session is listed once when the sessions folder is set to the archive%s', async (_, end) => {
  const paths = [session(1), session(2)];
  paths.forEach(archiveRollout);
  vi.stubEnv('CODEX_SESSIONS_DIR', archiveDirOf(paths[0]!) + end);
  await settle(w!);
  expect(await rows('SELECT path FROM files ORDER BY path')).toEqual(paths.map((path) => ({ path: archivedPath(path) })));
  expect(await rows('SELECT id, message_count::INT AS messages, input_tokens::INT AS input FROM sessions ORDER BY id')).toEqual(
    [1, 2].map((n) => ({ id: codexId(n), messages: 2, input: 100 })),
  );
});

describe.skipIf(!chmodStopsReads)('an archive that cannot be read', () => {
  it.each([
    ['the folder', (path: string) => lock(archiveDirOf(path))],
    ['anything in the folder, which can be listed', (path: string) => lock(archiveDirOf(path), 0o444)],
    ['the file', (path: string) => lock(storedAt(path))],
  ])('keeps what was indexed while access to %s is denied, and a deletion counts afterwards', async (_, deny) => {
    const [first, second] = [session(1), session(2)];
    await settle(w!);
    const before = await indexedOf('codex');
    for (const path of [first, second]) {
      archiveRollout(path);
      // Has the file read again.
      bumpMtime(archivedPath(path));
    }
    deny(first);
    for (const restart of [false, true]) {
      if (restart) w = await start(w);
      await passOf(w!.server);
      expect([restart, await indexedOf('codex')]).toEqual([restart, before]);
    }

    unlock();
    rmSync(archivedPath(first));
    await settle(w!);
    expect(await sessionIds(w!)).toEqual([codexId(2)]);
    expect(await rows('SELECT path FROM files')).toEqual([{ path: second }]);
  });
});

it.each([['plain', false], ['compressed', true]])('a %s archived session is brought back before it is resumed or forked', async (_, compressed) => {
  const spawn = { parent_thread_id: codexId(1), depth: 1, agent_role: 'explorer' };
  const parent = session(1);
  const run = rollout(2, { thread_source: 'subagent', source: { subagent: { thread_spawn: spawn } } }, 'Map the hills.');
  if (compressed) for (const path of [parent, run]) compressRollout(path);
  await settle(w!);
  const resumeOf = async (): Promise<unknown> => (await detailOf(w!, codexId(1))).resume;
  const id = codexId(1);
  const usual = { cwd: ACME, resumeCommand: `cd ${ACME} && codex resume ${id}`, forkCommand: `cd ${ACME} && codex fork ${id}` };
  expect(await resumeOf()).toEqual(usual);

  archiveRollout(run);
  await settle(w!);
  expect(await resumeOf()).toEqual(usual);
  archiveRollout(parent);
  await settle(w!);
  expect(await resumeOf()).toEqual({
    cwd: ACME,
    resumeCommand: `cd ${ACME} && codex unarchive ${id} && codex resume ${id}`,
    forkCommand: `cd ${ACME} && codex unarchive ${id} && codex fork ${id}`,
  });
  unarchiveRollout(parent);
  await settle(w!);
  expect(await resumeOf()).toEqual(usual);
});
