import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { githubToken } from '../../shared/test/fake-secrets.js';
import {
  GARBAGE, compressRollout, overwrite, packedPath, restoreRollout, rolloutsIn, zst, type ZstdOptions,
} from './compressed-rollout-fixture.js';
import { codexId, writeCodex } from './golden-fixtures/codex.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { ACME, clock, envDir, putLines } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { scanAll } from './index-upgrade-fixture.js';
import { rows } from './mirror-fixture.js';
import { chmodStopsReads, indexedOf, lock, passOf, settle, startServer, unlock, type Indexed, type Server } from './unreadable-fixture.js';

vi.setConfig({ testTimeout: 120_000 });
sandboxUser();
let server: Server = await startServer();

type Rec = Record<string, unknown>;
const sessionsDir = envDir('CODEX_SESSIONS_DIR');
const at = clock('2026-07-01T10:00:00.000Z');

const said = (role: 'user' | 'assistant', text: string): Rec => ({
  type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
const used = (input_tokens: number, output_tokens: number): Rec => ({
  type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens, output_tokens } } },
});
function rollout(n: number, meta: Rec, ...items: Rec[]): string {
  const id = codexId(n);
  const path = putLines(
    join(sessionsDir, '2026', '07', '01', `rollout-2026-07-01T10-00-00-${id}.jsonl`),
    [
      { type: 'session_meta', payload: { id, cwd: ACME, model_provider: 'openai', ...meta } },
      { type: 'turn_context', payload: { model: 'gpt-5.4', cwd: ACME } },
      ...items,
    ].map((r, i) => ({ timestamp: at(i), ...r })),
  );
  bumpMtime(path);
  return path;
}
const session = (n: number, text = 'first question'): string => rollout(n, {}, said('user', text), said('assistant', 'done'), used(100, 50));
const runOf = (parent: number, depth = 1): Rec => ({
  thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: codexId(parent), depth, agent_role: 'explorer' } } },
});
const addTurn = (path: string): void =>
  appendFileSync(path, jsonl([said('user', 'later question'), said('assistant', 'later answer'), used(7, 3)].map((r, i) => ({ timestamp: at(60 + i), ...r }))));

const textsOf = async (path: string): Promise<unknown[]> =>
  (await rows(`SELECT text_content FROM events WHERE file_path = '${path}' AND text_content <> '' ORDER BY ts, uuid`)).map((r) => r.text_content);
const sessionsOf = async (path: string): Promise<unknown[]> =>
  (await rows(`SELECT DISTINCT session_id FROM events WHERE file_path = '${path}'`)).map((r) => r.session_id);
const sessionRow = (n: number): Promise<Rec[]> =>
  rows(`SELECT id, message_count::INT AS messages, input_tokens::INT AS input, output_tokens::INT AS output FROM sessions WHERE id = '${codexId(n)}'`);
const FIRST = ['first question', 'done'];
const LATER = ['later question', 'later answer'];

async function get<T = Rec>(path: string): Promise<T> {
  const app = Fastify();
  await (await import('../src/routes/index.js')).registerRoutes(app);
  const res = await app.inject({ method: 'GET', url: `/api/sessions/${path}` });
  await app.close();
  expect([path, res.statusCode]).toEqual([path, 200]);
  return res.json<T>();
}

interface Shown {
  index: Indexed;
  pages: Rec[];
  secrets: Rec[];
}
async function everythingShown(): Promise<Shown> {
  const index = await indexedOf('codex');
  const pages: Rec[] = [];
  for (const { id } of index.sessions) pages.push(await get(String(id)));
  return { index, pages, secrets: await rows('SELECT * FROM secret_findings ORDER BY ALL') };
}
/** Without the size of the files, which a compressed rollout need not tell. */
const withoutSizes = (value: Shown): unknown =>
  JSON.parse(JSON.stringify(value, (key, v: unknown) => (/size_?bytes/i.test(key) ? undefined : typeof v === 'bigint' ? String(v) : v)));

/** The golden sessions have runs, a guardian review, a fork and edits. */
function writeWorld(): string[] {
  writeCodex();
  session(300, `use ${githubToken()}`);
  const paths = rolloutsIn(sessionsDir);
  paths.forEach(bumpMtime);
  return paths;
}
const PARENT = codexId(100);
const isOf = (id: string) => (path: string): boolean => path.endsWith(`${id}.jsonl`);

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  rmSync(sessionsDir, { recursive: true, force: true });
  await settle(server);
});
afterEach(() => {
  unlock();
  server.setPassListener(null);
  vi.restoreAllMocks();
});
afterAll(() => server.closeConnection());

const HEADERS: [string, ZstdOptions][] = [
  ['with the size of the content', {}],
  ['without the size of the content', { sized: false }],
];

describe.each(HEADERS)('rollouts that were compressed %s', (_, opts) => {
  const comparable = (shown: Shown): unknown => (opts.sized === false ? withoutSizes(shown) : shown);

  it('are indexed for the first time as the plain ones are', async () => {
    const paths = writeWorld();
    await settle(server);
    await scanAll(server);
    const plain = await everythingShown();
    expect(plain.index.sessions).toHaveLength(4);
    expect(plain.pages.filter((p) => (p.subagents as unknown[]).length > 0)).toHaveLength(1);
    expect(plain.index.edits.length).toBeGreaterThan(0);
    expect(plain.secrets).toHaveLength(1);

    for (const path of paths) compressRollout(path, opts);
    await server.closeConnection();
    server.discardDbFiles();
    rmSync(join(envDir('CLAUDESCOPE_HOME'), 'cache'), { recursive: true });
    server = await startServer(server);
    await settle(server);
    await scanAll(server);

    expect(comparable(await everythingShown())).toEqual(comparable(plain));
  });

  // Without the size of the content they are read again whatever their time is.
  it.each([['the same', false], ...(opts.sized === false ? [] : [['another', true] as const])] as const)(
    'stay the same sessions when that, or the way back, happens between two passes, with %s time',
    async (__, bumped) => {
      const paths = writeWorld();
      await settle(server);
      await scanAll(server);
      const plain = await everythingShown();
      let removed = 0;
      server.setPassListener((pass) => (removed += pass.removed));
      const expectSame = async (step: string): Promise<void> => {
        await settle(server);
        await scanAll(server);
        expect([step, removed]).toEqual([step, 0]);
        expect([step, comparable(await everythingShown())]).toEqual([step, comparable(plain)]);
      };
      const compress = (list: string[]): void => {
        for (const path of list) {
          compressRollout(path, opts);
          if (bumped) bumpMtime(packedPath(path));
        }
      };

      compress(paths.filter(isOf(PARENT)));
      await expectSame('only the parent is compressed');
      compress(paths.filter((p) => !isOf(PARENT)(p)));
      await expectSame('all are compressed');
      for (const path of paths.filter(isOf(PARENT))) {
        restoreRollout(path);
        if (bumped) bumpMtime(path);
      }
      await expectSame('only the parent is restored');
      for (const path of paths.filter((p) => !isOf(PARENT)(p))) restoreRollout(path);
      await expectSame('all are restored');
    },
  );
});

describe('a compressed rollout whose header holds the size of its content', () => {
  // zstd writes the size in 1, 2 or 4 bytes, and a size from 256 on less 256 in 2 bytes.
  it.each([1, 255, 256, 65_791, 65_792, 300_000])('has the time and size that it had before (%i bytes)', (size) => {
    const codex = server.connectors.find((c) => c.id === 'codex')!;
    const path = session(1);
    writeFileSync(path, 'x'.repeat(size));
    bumpMtime(path);
    const before = codex.statFile!(path);
    expect(before).toEqual({ mtimeMs: statSync(path).mtimeMs, size });
    compressRollout(path);
    expect(codex.statFile!(path)).toEqual(before);
    expect(codex.discover(codex.roots()[0]!)).toMatchObject([{ path, ...before }]);
  });

  it('is not read again, and leaves the fingerprint of its session as it is', async () => {
    const path = session(1);
    await settle(server);
    const before = await get(`${codexId(1)}/fingerprint`);
    compressRollout(path);
    expect(await get(`${codexId(1)}/fingerprint`)).toEqual(before);
    expect(await passOf(server)).toEqual({ reindexed: 0, failed: 0 });
    expect(await get(`${codexId(1)}/fingerprint`)).toEqual(before);

    restoreRollout(path);
    expect(await get(`${codexId(1)}/fingerprint`)).toEqual(before);
    expect(await passOf(server)).toEqual({ reindexed: 0, failed: 0 });
    addTurn(path);
    expect((await get(`${codexId(1)}/fingerprint`)).fingerprint).not.toBe(before.fingerprint);
  });
});

it.each(HEADERS)('a session that continues gets its new turns after the rollout is restored (%s)', async (_, opts) => {
  const path = session(1);
  compressRollout(path, opts);
  await settle(server);
  expect(await sessionRow(1)).toEqual([{ id: codexId(1), messages: 2, input: 100, output: 50 }]);

  restoreRollout(path);
  addTurn(path);
  bumpMtime(path);
  await settle(server);
  expect(await textsOf(path)).toEqual([...FIRST, ...LATER]);
  expect(await sessionRow(1)).toEqual([{ id: codexId(1), messages: 4, input: 107, output: 53 }]);
});

it('a rollout that is there in both forms is counted once, from the plain file', async () => {
  const path = session(1);
  const old = zst(readFileSync(path));
  addTurn(path);
  bumpMtime(path);
  writeFileSync(packedPath(path), old);
  const expectPlain = async (): Promise<void> => {
    expect(await rows('SELECT path FROM files')).toEqual([{ path }]);
    expect(await textsOf(path)).toEqual([...FIRST, ...LATER]);
    expect(await sessionRow(1)).toEqual([{ id: codexId(1), messages: 4, input: 107, output: 53 }]);
  };
  await settle(server);
  await expectPlain();
  overwrite(packedPath(path), GARBAGE);
  bumpMtime(packedPath(path));
  expect(await passOf(server)).toEqual({ reindexed: 0, failed: 0 });
  await expectPlain();
});

// The records of a thread between two others are only looked at for its parent.
it.each([['one block', 10_000], ['more than is read at first', 400_000]])(
  'a run finds its session through a compressed run whose first line takes %s',
  async (_, length) => {
    session(1);
    const between = rollout(2, { ...runOf(1), base_instructions: randomBytes(length).toString('base64').slice(0, length) }, said('user', 'Map the hills.'));
    const nested = rollout(3, runOf(2, 2), said('user', 'Map the caves.'));
    for (const path of rolloutsIn(sessionsDir)) compressRollout(path);
    if (length > 200_000) expect(statSync(packedPath(between)).size).toBeGreaterThan(256 * 1024);
    await settle(server);
    expect(await sessionsOf(between)).toEqual([codexId(1)]);
    expect(await sessionsOf(nested)).toEqual([codexId(1)]);
    const page = await get<{ subagents: Rec[] }>(codexId(1));
    expect(page.subagents.map((s) => [s.agentId, s.parentAgentId]).sort()).toEqual([[codexId(2), undefined], [codexId(3), codexId(2)]]);
  },
);

describe('a damaged compressed rollout', () => {
  it.each([...HEADERS, ['with a checksum', { checksum: true }] as const])('is never taken for a shorter one, wherever it is cut (%s)', async (_, opts) => {
    const codex = server.connectors.find((c) => c.id === 'codex')!;
    // Long and dull, so that it takes several blocks but few bytes.
    const path = session(1, 'many words '.repeat(40_000));
    const content = readFileSync(path);
    compressRollout(path, opts);
    const whole = readFileSync(packedPath(path));
    expect(await codex.compressedFile!(path)!.read()).toEqual(content);

    const accepted: number[] = [];
    for (let length = 0; length < whole.length; length++) {
      writeFileSync(packedPath(path), whole.subarray(0, length));
      const taken = await codex.compressedFile!(path)!.read().then(() => true, () => false);
      const prepared = await Promise.resolve().then(() => codex.prepare!(path)).then(() => true, () => false);
      if (taken || prepared) accepted.push(length);
    }
    expect(accepted).toEqual([]);
  });
});

describe('a damaged compressed rollout in the index', () => {
  const cut = (whole: Buffer): Buffer => whole.subarray(0, -1);
  // All damage is found in one place. What differs is the size that the file tells: as if it were whole, or its own.
  const DAMAGES: [string, ZstdOptions, (whole: Buffer) => Buffer][] = [
    ['cut, with the size of the content', {}, cut],
    ['garbage', {}, () => GARBAGE],
    ['cut, without the size of the content', { sized: false }, cut],
  ];

  it.each(DAMAGES)('keeps its rows while it is %s, and is indexed again once it is repaired', async (_, opts, damage) => {
    const path = session(1);
    await settle(server);
    const before = await indexedOf('codex');
    addTurn(path);
    bumpMtime(path);
    compressRollout(path, opts);
    const whole = readFileSync(packedPath(path));
    overwrite(packedPath(path), damage(whole));

    for (const restart of [false, true]) {
      if (restart) server = await startServer(server);
      expect([restart, await passOf(server)]).toEqual([restart, { reindexed: 0, failed: 1 }]);
      expect([restart, await indexedOf('codex')]).toEqual([restart, before]);
    }

    overwrite(packedPath(path), whole);
    await settle(server);
    expect(await textsOf(path)).toEqual([...FIRST, ...LATER]);
    expect(await sessionRow(1)).toEqual([{ id: codexId(1), messages: 4, input: 107, output: 53 }]);
    expect(await passOf(server)).toEqual({ reindexed: 0, failed: 0 });
  });

  it.each(DAMAGES.slice(0, 2))('that was never indexed is indexed once it is no longer %s, with the run below it', async (_, opts, damage) => {
    const parent = session(1);
    const between = rollout(2, runOf(1), said('user', 'Map the hills.'), used(10, 5));
    const nested = rollout(3, runOf(2, 2), said('user', 'Map the caves.'), used(10, 5));
    for (const path of [parent, between, nested]) compressRollout(path, opts);
    const whole = readFileSync(packedPath(between));
    overwrite(packedPath(between), damage(whole));
    await passOf(server);
    expect(await textsOf(parent)).toEqual(FIRST);
    expect(await textsOf(between)).toEqual([]);

    overwrite(packedPath(between), whole);
    await settle(server);
    expect(await textsOf(between)).toEqual(['Map the hills.']);
    expect(await sessionsOf(nested)).toEqual([codexId(1)]);
    expect(await rows('SELECT id FROM sessions')).toEqual([{ id: codexId(1) }]);
  });
});

it('a session gets back the edits of a rollout that was damaged while another one of it changed', async () => {
  const paths = writeWorld();
  for (const path of paths) compressRollout(path);
  await settle(server);
  const right = await indexedOf('codex');
  const packed = packedPath(paths.find(isOf(PARENT))!);
  const whole = readFileSync(packed);
  overwrite(packed, whole.subarray(0, -1));
  bumpMtime(packedPath(paths.find(isOf(codexId(150)))!));
  // Only a new process extracts edits again whose rows are the same.
  server = await startServer(server);
  await passOf(server);
  expect({ ...(await indexedOf('codex')), edits: null }).toEqual({ ...right, edits: null });

  overwrite(packed, whole);
  await settle(server);
  expect(await indexedOf('codex')).toEqual(right);
});

describe.skipIf(!chmodStopsReads)('a compressed rollout that cannot be read', () => {
  it.each([
    ['the file', (packed: string) => lock(packed)],
    ['its folder', (packed: string) => lock(dirname(packed))],
    ['anything in its folder, which can be listed', (packed: string) => lock(dirname(packed), 0o444)],
  ])('keeps its rows while access to %s is denied, and is read again afterwards', async (_, deny) => {
    const path = session(1);
    compressRollout(path);
    await settle(server);
    const before = await indexedOf('codex');
    restoreRollout(path);
    addTurn(path);
    bumpMtime(path);
    compressRollout(path);
    deny(packedPath(path));
    for (const restart of [false, true]) {
      if (restart) server = await startServer(server);
      expect((await passOf(server)).reindexed).toBe(0);
      expect([restart, await indexedOf('codex')]).toEqual([restart, before]);
    }
    unlock();
    await settle(server);
    expect(await textsOf(path)).toEqual([...FIRST, ...LATER]);
    expect(await passOf(server)).toEqual({ reindexed: 0, failed: 0 });
  });

  it('is reported by its plain path when only its name can be read', () => {
    const codex = server.connectors.find((c) => c.id === 'codex')!;
    const path = session(1);
    compressRollout(path);
    lock(dirname(path), 0o444);
    const unreadable: string[] = [];
    expect(codex.discover(codex.roots()[0]!, (p) => unreadable.push(p))).toEqual([]);
    expect(unreadable).toEqual([path]);
  });

  it('is not read in place of a plain file that cannot be read', async () => {
    const path = session(1);
    await settle(server);
    const before = await indexedOf('codex');
    writeFileSync(packedPath(path), zst(readFileSync(path)));
    addTurn(path);
    bumpMtime(path);
    lock(path);
    expect(await passOf(server)).toEqual({ reindexed: 0, failed: 1 });
    expect(await indexedOf('codex')).toEqual(before);
    unlock();
    await settle(server);
    expect(await textsOf(path)).toEqual([...FIRST, ...LATER]);
  });

  it.each([false, true])('gives its session the edits back that a change of another rollout cost it (after a restart: %s)', async (restart) => {
    const paths = writeWorld();
    for (const path of paths) compressRollout(path);
    await settle(server);
    const right = await indexedOf('codex');
    lock(packedPath(paths.find(isOf(PARENT))!));
    bumpMtime(packedPath(paths.find(isOf(codexId(150)))!));
    server = await startServer(server);
    await passOf(server);
    expect((await indexedOf('codex')).edits.length).toBeLessThan(right.edits.length);
    if (restart) server = await startServer(server);
    unlock();
    await settle(server);
    expect(await indexedOf('codex')).toEqual(right);
  });
});
