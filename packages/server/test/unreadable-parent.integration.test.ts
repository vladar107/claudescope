import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sandboxUser } from './golden-fixtures/index.js';
import { codexId } from './golden-fixtures/codex.js';
import { ACME, clock, envDir, put, putLines } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { rows } from './mirror-fixture.js';
import { chmodStopsReads, indexedOf, lock, passOf, startServer, unlock, type Indexed, type Server } from './unreadable-fixture.js';

sandboxUser();
let server: Server = await startServer();

type Rec = Record<string, unknown>;

/** A session with a run, and a run of that run. */
interface Family {
  session: string;
  root: string;
  middle: string;
  /** What only the middle run links to the session. */
  nested: string[];
  /** The file or folder through which the transcript names its runs, or a run its parent. */
  linksOf(path: string): string;
  folderOf(path: string): string;
}

const at = clock('2026-07-01T10:00:00.000Z');
// Longer than one read of the cache, and not a whole number of characters in it.
const LONG = `Map the caves. ${'пещера '.repeat(20_000)}`;

const said = (role: string, text: string): Rec => ({
  type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
function rollout(day: string, id: string, meta: Rec, items: Rec[], model = 'gpt-5.4'): string {
  return putLines(
    join(envDir('CODEX_SESSIONS_DIR'), '2026', '07', day, `rollout-2026-07-${day}T10-00-00-${id}.jsonl`),
    [
      { type: 'session_meta', payload: { id, cwd: ACME, model_provider: 'openai', ...meta } },
      { type: 'turn_context', payload: { model, cwd: ACME } },
      ...items,
      { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 } } } },
    ].map((r, i) => ({ timestamp: at(i), ...r })),
  );
}
const codexRun = (day: string, id: string, [parent, depth]: [string, number], prompt: string): string =>
  rollout(
    day, id,
    { thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: parent, depth, agent_role: 'explorer' } } } },
    [said('user', prompt), said('assistant', `One cave for ${id}.`)],
  );
const codexGuardian = (day: string, id: string, parent: string): string =>
  rollout(day, id, { thread_source: 'subagent', parent_thread_id: parent, source: { subagent: { other: 'guardian' } } }, [], 'codex-auto-review');

function writeCodexFamily(): Family {
  const [root, middle, nested] = [1, 2, 3].map(codexId) as [string, string, string];
  return {
    session: root,
    root: rollout('01', root, {}, [said('user', 'survey the hills'), said('assistant', 'Surveying.')]),
    middle: codexRun('02', middle, [root, 1], 'Map the hills.'),
    nested: [codexRun('03', nested, [middle, 2], LONG)],
    linksOf: (path) => path,
    folderOf: dirname,
  };
}

const conv = (n: number): string => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
function writeAntigravityFamily(): Family {
  const cli = envDir('ANTIGRAVITY_CLI_DIR');
  const step = (i: number, source: string, type: string, extra: Rec): Rec => ({ step_index: i, source, type, status: 'DONE', created_at: at(i), ...extra });
  // Neither run names its parent, so only the parent's spawn result links it.
  const conversation = (n: number, prompt: string, run?: number): string =>
    putLines(join(cli, 'brain', conv(n), '.system_generated', 'logs', 'transcript_full.jsonl'), [
      step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }),
      step(1, 'MODEL', 'PLANNER_RESPONSE', {
        content: `Working on ${n}.`, model: 'gemini-3-pro', input_tokens: 100, output_tokens: 10,
        ...(run ? { tool_calls: [{ name: 'invoke_subagent', args: { Prompt: `Task ${run}`, TypeName: 'scout' } }] } : {}),
      }),
      ...(run ? [step(2, 'MODEL', 'GENERIC', { content: `Created the following subagent\n${JSON.stringify({ conversationId: conv(run) })}` })] : []),
    ]);
  putLines(join(cli, 'history.jsonl'), [{ display: 'x', timestamp: 1, workspace: ACME, conversationId: conv(1) }]);
  return {
    session: conv(1),
    root: conversation(1, 'survey the hills', 2),
    middle: conversation(2, 'Task 2', 3),
    nested: [conversation(3, LONG)],
    linksOf: (path) => path,
    folderOf: (path) => dirname(dirname(dirname(path))),
  };
}

const grokDir = (id: string): string => join(envDir('GROK_SESSIONS_DIR'), encodeURIComponent(ACME), id);
const nameGrokRun = (parent: string, run: string): string =>
  put(join(grokDir(parent), 'subagents', run, 'meta.json'), { subagent_id: run, parent_session_id: parent, child_session_id: run, subagent_type: 'scout' });
function grokSession(id: string, prompt: string, kind: 'main' | 'subagent'): string {
  put(join(grokDir(id), 'summary.json'), {
    info: { id, cwd: ACME }, created_at: at(0), updated_at: at(90), current_model_id: 'grok-4.5', ...(kind === 'subagent' ? { session_kind: kind } : {}),
  });
  return putLines(join(grokDir(id), 'chat_history.jsonl'), [
    { type: 'user', prompt_index: 0, content: [{ type: 'text', text: `<user_query>\n${prompt}\n</user_query>` }] },
    { type: 'assistant', content: `Working on ${id}.`, model_id: 'grok-4.5' },
  ]);
}
function writeGrokFamily(): Family {
  nameGrokRun('grok-root', 'grok-middle');
  nameGrokRun('grok-middle', 'grok-nested');
  return {
    session: 'grok-root',
    root: grokSession('grok-root', 'survey the hills', 'main'),
    middle: grokSession('grok-middle', 'Map the hills.', 'subagent'),
    nested: [grokSession('grok-nested', LONG, 'subagent')],
    linksOf: (path) => join(dirname(path), 'subagents'),
    folderOf: dirname,
  };
}

const families = new Map<string, Family>();
const each = async (check: (agent: string, family: Family) => Promise<void> | void): Promise<void> => {
  for (const [agent, family] of families) await check(agent, family);
};
const snapshot = async (): Promise<Record<string, Indexed>> =>
  Object.fromEntries(await Promise.all([...families.keys()].map(async (agent) => [agent, await indexedOf(agent)] as const)));
let right: Record<string, Indexed>;

const pass = (): Promise<{ reindexed: number; failed: number }> => passOf(server);
const sessionsOf = async (path: string): Promise<unknown[]> =>
  (await rows(`SELECT DISTINCT session_id FROM events WHERE file_path = '${path}' ORDER BY 1`)).map((r) => r.session_id);
const sessionIds = async (agent: string): Promise<unknown[]> =>
  (await rows(`SELECT id FROM sessions WHERE connector_id = '${agent}' ORDER BY id`)).map((r) => r.id);

beforeAll(async () => {
  families.set('codex', writeCodexFamily());
  families.set('antigravity', writeAntigravityFamily());
  families.set('grok', writeGrokFamily());
  await pass();
  right = await snapshot();
});
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  unlock();
  vi.restoreAllMocks();
});
afterAll(() => server.closeConnection());

/** Reads every transcript again, so that a test starts from a right index whatever the one before it left. */
async function readAll(): Promise<void> {
  await each((_, { root, middle, nested }) => [root, middle, ...nested].forEach(bumpMtime));
  expect(await pass()).toMatchObject({ failed: 0 });
  expect(await snapshot()).toEqual(right);
}

it('puts the runs of every depth into the session', async () => {
  await each(async (agent, { session, root, middle, nested }) => {
    expect([agent, await sessionIds(agent)]).toEqual([agent, [session]]);
    for (const path of [root, middle, ...nested]) expect([path, await sessionsOf(path)]).toEqual([path, [session]]);
  });
});

const unreadableParts: [string, (family: Family) => { path: string; runs: string[] }][] = [
  ['the session', (f) => ({ path: f.linksOf(f.root), runs: [f.middle, ...f.nested] })],
  ['the folder of the session', (f) => ({ path: f.folderOf(f.root), runs: [f.middle, ...f.nested] })],
  ['the run between', (f) => ({ path: f.linksOf(f.middle), runs: f.nested })],
  ['the folder of the run between', (f) => ({ path: f.folderOf(f.middle), runs: f.nested })],
];

describe.skipIf(!chmodStopsReads)('a changed run', () => {
  beforeEach(readAll);

  const cases = unreadableParts.flatMap(([name, part]) => [false, true].map((restart) => ({ name, part, restart })));

  it.each(cases)('stays in its session while $name cannot be read (after a restart: $restart)', async ({ part, restart }) => {
    const runs: string[] = [];
    await each((_, family) => {
      const { path, runs: changed } = part(family);
      runs.push(...changed);
      lock(path);
    });
    if (restart) server = await startServer(server);
    // Twice, so that the second change finds what the first one left.
    for (let i = 0; i < 2; i++) {
      runs.forEach(bumpMtime);
      const { reindexed, failed } = await pass();
      expect([reindexed >= runs.length, failed]).toEqual([true, 0]);
      expect(await snapshot()).toEqual(right);
    }
    unlock();
    expect(await pass()).toMatchObject({ failed: 0 });
    expect(await snapshot()).toEqual(right);
  });

  it('gets what was added to it into its session, as a rebuild does', async () => {
    const lines: Record<string, Rec> = {
      codex: { timestamp: at(50), ...said('assistant', 'A second cave.') },
      antigravity: { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(50), content: 'A second cave.' },
      grok: { type: 'assistant', content: 'A second cave.', model_id: 'grok-4.5' },
    };
    const contents = new Map<string, Buffer>();
    await each((_, family) => lock(family.folderOf(family.middle)));
    server = await startServer(server);
    try {
      await each((agent, { nested: [path] }) => {
        contents.set(path!, readFileSync(path!));
        appendFileSync(path!, jsonl([lines[agent]]));
        bumpMtime(path!);
      });
      expect(await pass()).toMatchObject({ failed: 0 });
      await each(async (agent, { session, nested }) => {
        expect([agent, await sessionIds(agent)]).toEqual([agent, [session]]);
        expect(await rows(`SELECT session_id FROM events WHERE file_path = '${nested[0]}' AND text_content LIKE '%A second cave.%'`)).toEqual([{ session_id: session }]);
      });
      unlock();
      await pass();
      const after = await snapshot();
      await server.closeConnection();
      for (const name of ['index.duckdb', 'cache']) rmSync(join(envDir('CLAUDESCOPE_HOME'), name), { recursive: true });
      server = await startServer();
      await pass();
      expect(after).toEqual(await snapshot());
    } finally {
      for (const [path, content] of contents) writeFileSync(path, content);
    }
  });
});

describe.skipIf(!chmodStopsReads)('a changed Codex guardian review', () => {
  // Its stored cost comes from the model that its parent used at the time.
  it.each([
    ['rollout', false, (path: string) => path],
    ['rollout', true, (path: string) => path],
    ['folder', false, dirname],
    ['folder', true, dirname],
  ])('is not read, and keeps its session and cost, while the %s of its parent cannot be read (after a restart: %s)', async (_, restart, part) => {
    await readAll();
    const { session, middle } = families.get('codex')!;
    const review = codexGuardian('04', codexId(4), codexId(2));
    try {
      await pass();
      const before = await indexedOf('codex');
      expect(await rows(`SELECT session_id, pricing_model FROM events WHERE file_path = '${review}'`)).toEqual([{ session_id: session, pricing_model: 'gpt-5.4' }]);
      lock(part(middle));
      if (restart) server = await startServer(server);
      bumpMtime(review);
      for (let i = 0; i < 2; i++) {
        expect(await pass()).toEqual({ reindexed: 0, failed: 1 });
        expect(await indexedOf('codex')).toEqual(before);
      }
      unlock();
      expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
      expect(await indexedOf('codex')).toEqual(before);
    } finally {
      unlock();
      rmSync(review);
    }
  });
});

describe.skipIf(!chmodStopsReads)('a Codex run that was never indexed', () => {
  const [middle, nested, guardian] = [12, 13, 14].map(codexId) as [string, string, string];
  let added: string[] = [];

  beforeEach(async () => {
    await readAll();
    added = [];
  });
  afterEach(async () => {
    unlock();
    for (const path of added) rmSync(path, { force: true });
    await pass();
    expect(await indexedOf('codex')).toEqual(right.codex);
  });
  const runsOf = (session: string): string[] => {
    added = [
      codexRun('12', middle, [session, 1], 'Map the lakes.'),
      codexRun('13', nested, [middle, 2], 'Map the rivers.'),
      codexGuardian('13', guardian, middle),
    ];
    return [...added];
  };

  it.each([
    ['the run between', false, (path: string) => path],
    ['the run between', true, (path: string) => path],
    ['the folder of the run between', false, dirname],
    ['the folder of the run between', true, dirname],
  ])('waits while %s cannot be read (after a restart: %s)', async (_, restart, part) => {
    const { session } = families.get('codex')!;
    const [between, ...below] = runsOf(session) as [string, string, string];
    lock(part(between));
    if (restart) server = await startServer(server);
    const failed = part(between) === between ? 3 : 2;
    // A run whose parents can all be read does not wait for the others.
    const other = codexRun('14', codexId(15), [session, 1], 'Map the roads.');
    added.push(other);
    expect(await pass()).toEqual({ reindexed: 1, failed });
    expect(await sessionsOf(other)).toEqual([session]);
    for (let i = 0; i < 2; i++) {
      for (const path of [between, ...below]) expect([path, await sessionsOf(path)]).toEqual([path, []]);
      expect(await sessionIds('codex')).toEqual([session]);
      expect(await pass()).toEqual({ reindexed: 0, failed });
    }
    unlock();
    expect(await pass()).toEqual({ reindexed: 3, failed: 0 });
    for (const path of [between, ...below]) expect([path, await sessionsOf(path)]).toEqual([path, [session]]);
    expect(await sessionIds('codex')).toEqual([session]);
  });

  // A run of depth 1 names its session, so the session of its own runs is known too.
  it.each([
    ['rollout', false, (path: string) => path],
    ['rollout', true, (path: string) => path],
    ['folder', false, dirname],
    ['folder', true, dirname],
  ])('is indexed at once while the %s of its session cannot be read and was never indexed either (after a restart: %s)', async (_, restart, part) => {
    const session = codexId(20);
    const root = rollout('11', session, {}, [said('user', 'survey the coast')]);
    const runs = runsOf(session);
    added.push(root);
    lock(part(root));
    if (restart) server = await startServer(server);
    expect(await pass()).toEqual({ reindexed: 3, failed: part(root) === root ? 1 : 0 });
    for (const path of runs) expect([path, await sessionsOf(path)]).toEqual([path, [session]]);
    expect(await sessionIds('codex')).toEqual([families.get('codex')!.session, session]);
    unlock();
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    for (const path of [root, ...runs]) expect([path, await sessionsOf(path)]).toEqual([path, [session]]);
    expect(await sessionIds('codex')).toEqual([families.get('codex')!.session, session]);
  });

  it('is indexed at once while the rollout of its indexed session cannot be read', async () => {
    const { session, root } = families.get('codex')!;
    lock(root);
    const runs = runsOf(session);
    expect(await pass()).toEqual({ reindexed: 3, failed: 0 });
    for (const path of runs) expect([path, await sessionsOf(path)]).toEqual([path, [session]]);
  });

  it('is indexed under the id of a session that is gone while the folder of another day cannot be read', async () => {
    const gone = codexId(21);
    const other = rollout('15', codexId(22), {}, [said('user', 'survey the plains')]);
    const run = codexRun('16', codexId(23), [gone, 1], 'Map the wells.');
    added.push(other, run);
    lock(dirname(other));
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await sessionsOf(run)).toEqual([gone]);
    unlock();
    expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
    expect(await sessionsOf(run)).toEqual([gone]);
  });

  it('is indexed when the run between is gone, not unreadable', async () => {
    const [between, ...below] = runsOf(families.get('codex')!.session) as [string, string, string];
    rmSync(between);
    expect(await pass()).toEqual({ reindexed: 2, failed: 0 });
    for (const path of below) expect([path, await sessionsOf(path)]).toEqual([path, [middle]]);
  });
});

describe.skipIf(!chmodStopsReads)('a Grok run that was never indexed', () => {
  beforeEach(readAll);

  const session = 'grok-root';
  const cases = ['grok-root', 'grok-middle'].flatMap((parent) =>
    ['.', 'subagents'].flatMap((folder) => [false, true].map((restart) => [parent, folder, restart] as const)));

  it.each(cases)('waits while the folder %s/%s of its parent cannot be read (after a restart: %s)', async (parent, folder, restart) => {
    nameGrokRun(parent, 'grok-late');
    lock(join(grokDir(parent), folder));
    if (restart) server = await startServer(server);
    const run = grokSession('grok-late', 'Map the wells.', 'subagent');
    const other = grokSession('grok-other', 'survey the plains', 'main');
    try {
      expect(await pass()).toEqual({ reindexed: 1, failed: 1 });
      expect(await sessionIds('grok')).toEqual(['grok-other', session]);
      expect(await sessionsOf(run)).toEqual([]);
      expect(await pass()).toEqual({ reindexed: 0, failed: 1 });
      unlock();
      expect(await pass()).toEqual({ reindexed: 1, failed: 0 });
      expect(await sessionsOf(run)).toEqual([session]);
      expect(await sessionIds('grok')).toEqual(['grok-other', session]);
    } finally {
      unlock();
      for (const path of [dirname(run), dirname(other), join(grokDir(parent), 'subagents', 'grok-late')]) rmSync(path, { recursive: true });
    }
    await pass();
    expect(await indexedOf('grok')).toEqual(right.grok);
  });
});
