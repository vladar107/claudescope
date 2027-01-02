import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addNames, nameLine, namesFile } from './codex-names-fixture.js';
import { compressRollout, packedPath } from './compressed-rollout-fixture.js';
import { codexId } from './golden-fixtures/codex.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { ACME, clock, envDir, putLines } from './golden-fixtures/shared.js';
import { bumpMtime } from './helpers.js';
import { rows } from './mirror-fixture.js';
import { chmodStopsReads, lock, passOf, startServer, unlock, type Server } from './unreadable-fixture.js';

sandboxUser();
let server: Server = await startServer();

type Rec = Record<string, unknown>;
const sessionsDir = envDir('CODEX_SESSIONS_DIR');
const index = namesFile(sessionsDir);
const at = clock('2026-07-20T09:00:00.000Z');

const said = (role: 'user' | 'assistant', ...texts: string[]): Rec => ({
  type: 'response_item', payload: { type: 'message', role, content: texts.map((text) => ({ type: role === 'user' ? 'input_text' : 'output_text', text })) },
});
function rollout(n: number, meta: Rec, ...items: Rec[]): string {
  const id = codexId(n);
  return putLines(
    join(sessionsDir, '2026', '07', '20', `rollout-2026-07-20T09-00-00-${id}.jsonl`),
    [
      { type: 'session_meta', payload: { id, cwd: ACME, model_provider: 'openai', ...meta } },
      { type: 'turn_context', payload: { model: 'gpt-5.4', cwd: ACME } },
      ...items,
      { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 } } } },
    ].map((r, i) => ({ timestamp: at(i), ...r })),
  );
}
const session = (n: number, prompt: string): string => rollout(n, {}, said('user', prompt), said('assistant', 'Done.'));
const name = (n: number, threadName: string): void => addNames(sessionsDir, [codexId(n), threadName]);

const loads = async (reindexed: number): Promise<void> => {
  expect(await passOf(server)).toEqual({ reindexed, failed: 0 });
  expect(await passOf(server)).toEqual({ reindexed: 0, failed: 0 });
};
const restart = async (): Promise<void> => {
  server = await startServer(server);
};

type Shown = Record<string, [title: unknown, derived: unknown]>;
async function shown(): Promise<Shown> {
  const sessions = await rows('SELECT id, title, title_derived FROM sessions ORDER BY id');
  return Object.fromEntries(sessions.map((s) => [s.id, [s.title, s.title_derived]]));
}
const expectShown = async (expected: [n: number, title: string, derived: boolean][]): Promise<void> =>
  expect(await shown()).toEqual(Object.fromEntries(expected.map(([n, title, derived]) => [codexId(n), [title, derived]])));

beforeEach(async () => {
  rmSync(sessionsDir, { recursive: true, force: true });
  rmSync(index, { force: true });
  await passOf(server);
  await expectShown([]);
});
afterEach(unlock);
afterAll(() => server.closeConnection());

describe('the title of a session', () => {
  it('is its last stored name, whatever else is in the file', async () => {
    for (const n of [1, 2, 3, 4, 5]) session(n, `first message ${n}`);
    const broken = [
      '{"id": "torn', '[1, 2]', 'null', '7', '"text"', '{}', '',
      JSON.stringify({ thread_name: 'Of nobody' }),
      JSON.stringify({ id: 7, thread_name: 'Of a number' }),
      JSON.stringify(nameLine('an-unknown-session', 'Of an unknown session')),
      ...[{}, { thread_name: '' }, { thread_name: '  ' }, { thread_name: null }, { thread_name: 7 }, { thread_name: ['x'] }].flatMap((rest) =>
        [2, 4].map((n) => JSON.stringify({ id: codexId(n), ...rest })),
      ),
    ];
    writeFileSync(index, [
      JSON.stringify(nameLine(codexId(1), 'Early name')),
      JSON.stringify(nameLine(codexId(2), 'Only name')),
      ...broken,
      JSON.stringify(nameLine(codexId(3), 'Another session')),
      JSON.stringify(nameLine(codexId(1), 'Later name')),
      // Codex is still writing this line.
      JSON.stringify(nameLine(codexId(5), 'Half a name')).slice(0, -5),
    ].join('\n'));

    await loads(5);

    await expectShown([
      [1, 'Later name', false],
      [2, 'Only name', false],
      [3, 'Another session', false],
      [4, 'first message 4', true],
      [5, 'first message 5', true],
    ]);
  });

  const PROMPT = 'please add the exchange rates of today to the report, and then send it to the whole team';
  const AGENTS = `# AGENTS.md instructions for ${ACME}\n\n<INSTRUCTIONS>\nBe brief.\n</INSTRUCTIONS>`;
  const ENVIRONMENT = `<environment_context>\n  <cwd>${ACME}</cwd>\n</environment_context>`;
  const messages: [string, string, Rec[]][] = [
    ['alone', PROMPT, [said('user', PROMPT)]],
    ['over several lines', 'add the\n  rates   of today\nto the report, and send it', [said('user', 'add the\n  rates   of today\nto the report, and send it')]],
    ['no longer than the name', 'add the rates', [said('user', 'add the rates')]],
    ['after the context, in a message of its own', PROMPT, [said('user', AGENTS, ENVIRONMENT), said('user', PROMPT)]],
    ['after the context, in the same message', PROMPT, [said('user', ENVIRONMENT, PROMPT)]],
    ['after the context, in the same text', PROMPT, [said('user', `${AGENTS}\n${ENVIRONMENT}\n${PROMPT}`)]],
  ];

  it('is not the cut start of the first message, wherever that stands', async () => {
    messages.forEach(([, , items], i) => rollout(i, {}, ...items, said('assistant', 'Done.'), said('user', 'go on')));
    await loads(messages.length);
    const before = await shown();
    for (const [i, [place]] of messages.entries()) expect(before[codexId(i)]![1], place).toBe(true);

    messages.forEach(([, prompt], i) => name(i, prompt.slice(0, 36)));
    await passOf(server);
    expect(await shown()).toEqual(before);

    messages.forEach(([place], i) => name(i, `Rates, ${place}`));
    await passOf(server);
    await expectShown(messages.map(([place], i) => [i, `Rates, ${place}`, false]));
  });
});

describe.each([['plain', false], ['compressed', true]])('an indexed session in a %s rollout', (_, compressed) => {
  // The index keeps the same of both forms, so a restart is the same for both.
  const RESTARTS = compressed ? [false] : [false, true];

  it.each(RESTARTS)('gets a name that is new, changed or gone, without a change of its rollout (restarts: %s)', async (restarts) => {
    const next = async (reindexed: number): Promise<void> => {
      if (restarts) await restart();
      await loads(reindexed);
    };
    const paths = [session(1, 'first message 1'), session(2, 'first message 2')];
    if (compressed) paths.forEach((path) => compressRollout(path));
    await next(2);
    await expectShown([[1, 'first message 1', true], [2, 'first message 2', true]]);

    for (const title of ['Early name', 'Later name']) {
      name(1, title);
      await next(1);
      await expectShown([[1, title, false], [2, 'first message 2', true]]);
    }

    name(1, 'Later name');
    addNames(sessionsDir, ['an-unknown-session', 'Of an unknown session']);
    appendFileSync(index, '{"id": "torn\n');
    await next(0);
    await expectShown([[1, 'Later name', false], [2, 'first message 2', true]]);

    rmSync(index);
    await next(1);
    await expectShown([[1, 'first message 1', true], [2, 'first message 2', true]]);
  });

  it.skipIf(!chmodStopsReads).each(RESTARTS)('keeps its title while the names cannot be read (restarts: %s)', async (restarts) => {
    const PROMPT = 'a first message that is longer than the name that Codex cuts from it';
    const paths = [session(1, 'first message 1'), session(2, 'first message 2'), session(3, PROMPT)];
    if (compressed) paths.forEach((path) => compressRollout(path));
    addNames(sessionsDir, [codexId(1), 'The name'], [codexId(3), PROMPT.slice(0, 36)], [codexId(4), 'A later one']);
    await loads(3);
    const kept: [number, string, boolean][] = [[1, 'The name', false], [2, 'first message 2', true], [3, PROMPT, true]];
    await expectShown(kept);

    lock(index);
    if (restarts) await restart();
    await passOf(server);
    await loads(0);
    await expectShown(kept);

    for (const path of paths) bumpMtime(compressed ? packedPath(path) : path);
    session(4, 'first message 4');
    await loads(4);
    expect(await shown()).toMatchObject(Object.fromEntries(kept.map(([n, ...rest]) => [codexId(n), rest])));
    if (restarts) await restart();
    await loads(0);
    expect(await shown()).toMatchObject(Object.fromEntries(kept.map(([n, ...rest]) => [codexId(n), rest])));

    unlock();
    await passOf(server);
    await loads(0);
    await expectShown([...kept, [4, 'A later one', false]]);
    name(1, 'Renamed');
    await loads(1);
    await expectShown([[1, 'Renamed', false], ...kept.slice(1), [4, 'A later one', false]]);
  });
});

describe('a rollout that belongs to the session of another one', () => {
  const runs: [string, Rec][] = [
    ['a subagent', { thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: codexId(1), depth: 1, agent_role: 'explorer' } } } }],
    ['a guardian', { thread_source: 'subagent', parent_thread_id: codexId(1), source: { subagent: { other: 'guardian' } } }],
  ];

  const writeRuns = (): string[] =>
    runs.map(([, meta], i) => rollout(2 + i, meta, said('user', 'Map the caves.'), said('assistant', 'One cave.')));

  it('never names it', async () => {
    session(1, 'first message 1');
    const paths = writeRuns();
    for (const n of [2, 3]) name(n, 'Guardian review');
    await loads(3);
    for (const [i, [run]] of runs.entries()) {
      expect(await rows(`SELECT DISTINCT session_id FROM events WHERE file_path = '${paths[i]}'`), run).toEqual([{ session_id: codexId(1) }]);
    }
    await expectShown([[1, 'first message 1', true]]);

    name(1, 'The session');
    await loads(1);
    await expectShown([[1, 'The session', false]]);
    paths.forEach((path) => bumpMtime(path));
    await loads(2);
    await expectShown([[1, 'The session', false]]);
    for (const n of [2, 3]) name(n, 'Another review');
    await passOf(server);
    await expectShown([[1, 'The session', false]]);

    for (const path of paths) rmSync(path);
    await passOf(server);
    await expectShown([[1, 'The session', false]]);
  });

  const PROMPT = 'a first message that is longer than the name that Codex cuts from it';
  it.each([
    ['its last name is the start of the prompt', () => name(1, PROMPT.slice(0, 36))],
    ['the file of names is deleted', () => rmSync(index)],
  ])('does not keep the title that the session loses when %s', async (_, lose) => {
    session(1, PROMPT);
    writeRuns();
    name(1, 'The session');
    await loads(3);
    expect(await rows('SELECT DISTINCT session_id FROM events')).toEqual([{ session_id: codexId(1) }]);
    await expectShown([[1, 'The session', false]]);

    lose();
    await loads(1);
    await expectShown([[1, PROMPT, true]]);
    await server.rebuildIndex();
    await expectShown([[1, PROMPT, true]]);
  });
});
