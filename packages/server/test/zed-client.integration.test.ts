import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DuckDBConnection } from '@duckdb/node-api';
import type { ProjectMeta, SessionMeta } from '@claudescope/shared';
import { filesIn, startWriter, type Writer } from './antigravity-summaries-fixture.js';
import { sandboxUser } from './golden-fixtures/index.js';
import { ACME, clock, envDir, putLines, sandboxHome } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { passWithFailedWrite } from './index-upgrade-fixture.js';
import { rows } from './mirror-fixture.js';
import { chmodStopsReads, indexedOf, lock, passOf, startServer, unlock, type Server } from './unreadable-fixture.js';
import { addThreads, deleteThread, execZed, threadSql, zedDb } from './zed-fixture.js';

sandboxUser();
const zed = envDir('ZED_DATA_DIR');
const claude = envDir('CLAUDE_PROJECTS_DIR');
const PAUSE_MS = 30_000;

let now = Date.now();
vi.spyOn(Date, 'now').mockImplementation(() => now);
const wait = (ms = PAUSE_MS): void => void (now += ms);

let server: Server = await startServer();
let writer: Writer | undefined;

const sid = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const [ONE, TWO, THREE, FOUR] = [sid(1), sid(2), sid(3), sid(4)];
const at = clock('2026-07-20T09:00:00.000Z');
const transcriptOf = (id: string): string => join(claude, '-golden-acme', `${id}.jsonl`);

const turn = (id: string, n: number, entrypoint = 'sdk-cli'): object[] => {
  const base = { sessionId: id, cwd: ACME, isSidechain: false, entrypoint };
  return [
    { ...base, type: 'user', uuid: `${id}-u${n}`, parentUuid: null, timestamp: at(n * 2), message: { role: 'user', content: `prompt ${n}` } },
    {
      ...base, type: 'assistant', uuid: `${id}-a${n}`, parentUuid: `${id}-u${n}`, timestamp: at(n * 2 + 1),
      message: { id: `msg-${id}-${n}`, role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 5 } },
    },
  ];
};
const converse = (id: string, entrypoint?: string): string => putLines(transcriptOf(id), turn(id, 0, entrypoint));
function goOn(id: string, n: number): void {
  appendFileSync(transcriptOf(id), jsonl(turn(id, n)));
  bumpMtime(transcriptOf(id));
}

const pass = (): Promise<{ reindexed: number; failed: number }> => passOf(server);
/** A pass that reads this many transcripts, and one that finds nothing more to do. */
const loads = async (reindexed: number): Promise<void> => {
  expect(await pass()).toEqual({ reindexed, failed: 0 });
  await idles();
};
async function idles(): Promise<void> {
  const version = server.getDataVersion();
  expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
  expect(server.getDataVersion()).toBe(version);
}
/** A pass that changes the index once without reading a transcript. */
async function derives(): Promise<void> {
  const version = server.getDataVersion();
  expect(await pass()).toEqual({ reindexed: 0, failed: 0 });
  expect(server.getDataVersion()).toBe(version + 1);
  await idles();
}
const restart = async (): Promise<void> => {
  server = await startServer(server);
};

type Run = (this: DuckDBConnection, ...args: Parameters<DuckDBConnection['run']>) => ReturnType<DuckDBConnection['run']>;
async function withRun<T>(wrap: (run: Run) => Run, act: () => Promise<T>): Promise<T> {
  const replacement = wrap(DuckDBConnection.prototype.run);
  const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(replacement);
  try {
    return await act();
  } finally {
    spy.mockRestore();
  }
}

// A stop at a write to the in-memory database leaves the same index as a stop at the next write to the file.
const changesFile = (sql: string): boolean =>
  !/^\s*(SELECT|WITH|FROM|DESCRIBE)\b/i.test(sql) && !/^\s*(CREATE|DROP|INSERT|DELETE|UPDATE)\b[\sA-Z]*\bstage\./.test(sql);

/** A pass that ends at the write to the index file with this number. Returns whether there was such a write. */
async function passThatStopsAt(index: number): Promise<boolean> {
  let writes = 0;
  const stopping = (run: Run): Run =>
    function (sql, ...rest) {
      if (changesFile(sql)) writes += 1;
      return writes > index ? Promise.reject(new Error('the process stopped')) : run.call(this, sql, ...rest);
    };
  await withRun(stopping, () => server.reindex().catch(() => {}));
  return writes > index;
}

/** The statements of a pass that reads no transcript. */
async function sqlOfPass(): Promise<string[]> {
  const statements: string[] = [];
  const recording = (run: Run): Run =>
    function (sql, ...rest) {
      statements.push(sql);
      return run.call(this, sql, ...rest);
    };
  expect(await withRun(recording, pass)).toEqual({ reindexed: 0, failed: 0 });
  return statements;
}

const surfaces = async (): Promise<Record<string, unknown>> =>
  Object.fromEntries((await rows('SELECT id, surface FROM sessions ORDER BY id')).map((r) => [r.id, r.surface]));

const storedList = (): Promise<unknown> => rows("SELECT value FROM meta WHERE key = 'session_clients'");

/** The whole index, and that of a rebuild. */
async function expectSameAsRebuilt(): Promise<void> {
  const contents = async () => ({ ...(await indexedOf('claude-code')), clients: await storedList() });
  const before = await contents();
  expect(before.sessions.length).toBeGreaterThan(0);
  await server.rebuildIndex();
  expect(await contents()).toEqual(before);
}

beforeEach(async () => {
  for (const dir of [zed, claude]) rmSync(dir, { recursive: true, force: true });
  wait();
  await pass();
  expect(await surfaces()).toEqual({});
});
afterEach(async () => {
  unlock();
  await writer?.close();
  writer = undefined;
});
afterAll(async () => {
  await server.closeConnection();
  vi.restoreAllMocks();
});

describe('a session in the list of Zed', () => {
  it('is "zed", and every other session keeps its client', async () => {
    converse(ONE);
    converse(TWO);
    converse(THREE);
    converse(FOUR, 'cli');
    addThreads(
      zedDb(zed),
      { session: null },
      { session: ONE },
      { session: THREE, agent: 'another-acp' },
      { session: null, agent: 'another-acp' },
      { session: FOUR },
      { session: sid(99) },
    );

    await loads(4);

    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'sdk-cli', [THREE]: 'sdk-cli', [FOUR]: 'cli' });
  });

  it('is "zed" in the list of sessions, its filter and the clients of the project', async () => {
    for (const id of [ONE, TWO, THREE]) converse(id);
    converse(FOUR, 'cli');
    addThreads(zedDb(zed), { session: ONE }, { session: TWO }, { session: FOUR });
    await loads(4);

    const { default: Fastify } = await import('fastify');
    const { registerRoutes } = await import('../src/routes/index.js');
    const app = Fastify();
    try {
      await registerRoutes(app);
      const get = async <T>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;
      const listed = async (query = ''): Promise<Record<string, unknown>> =>
        Object.fromEntries((await get<SessionMeta[]>(`/api/sessions${query}`)).map((s) => [s.id, s.surface]));

      expect(await listed()).toEqual({ [ONE]: 'zed', [TWO]: 'zed', [THREE]: 'sdk-cli', [FOUR]: 'cli' });
      expect(await listed('?surface=zed')).toEqual({ [ONE]: 'zed', [TWO]: 'zed' });
      expect(await listed('?surface=sdk-cli')).toEqual({ [THREE]: 'sdk-cli' });
      const project = (await get<ProjectMeta[]>('/api/projects')).find((p) => p.cwd === ACME)!;
      expect(project.surfaces).toEqual([
        { surface: 'zed', sessionCount: 2 },
        { surface: 'cli', sessionCount: 1 },
        { surface: 'sdk-cli', sessionCount: 1 },
      ]);
    } finally {
      await app.close();
    }
  });

  it('is "zed" from its first pass when Zed listed it before', async () => {
    addThreads(zedDb(zed), { session: ONE });
    await pass();
    converse(ONE);
    await loads(1);
    expect(await surfaces()).toEqual({ [ONE]: 'zed' });
  });

  it('becomes "zed" when Zed lists it later, without reading a transcript', async () => {
    for (const id of [ONE, TWO]) converse(id);
    await loads(2);
    expect(await surfaces()).toEqual({ [ONE]: 'sdk-cli', [TWO]: 'sdk-cli' });

    addThreads(zedDb(zed), { session: null });
    await idles();
    wait();
    execZed(zedDb(zed), `UPDATE sidebar_threads SET session_id = '${ONE}'`);
    await derives();
    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'sdk-cli' });
  });

  it('of any SDK client is "zed", and gets its recorded client back when its thread is deleted', async () => {
    converse(ONE);
    converse(TWO, 'sdk-ts');
    addThreads(zedDb(zed), { session: ONE }, { session: TWO });
    await loads(2);
    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'zed' });

    deleteThread(zedDb(zed), ONE);
    wait();
    await derives();
    expect(await surfaces()).toEqual({ [ONE]: 'sdk-cli', [TWO]: 'zed' });

    deleteThread(zedDb(zed), TWO);
    wait();
    await derives();
    expect(await surfaces()).toEqual({ [ONE]: 'sdk-cli', [TWO]: 'sdk-ts' });
  });

  it('is found 30 seconds after the last read of a changed database, not sooner', async () => {
    for (const id of [ONE, TWO]) converse(id);
    addThreads(zedDb(zed), { session: ONE });
    await loads(2);

    addThreads(zedDb(zed), { session: TWO });
    wait(PAUSE_MS - 1);
    await idles();
    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'sdk-cli' });
    wait(1);
    await derives();
    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'zed' });
  });

  it('stays "zed" when its transcript grows, and the index equals a rebuilt one', async () => {
    for (const id of [ONE, TWO, THREE]) converse(id);
    converse(FOUR, 'cli');
    addThreads(zedDb(zed), { session: ONE }, { session: FOUR });
    await loads(4);

    goOn(ONE, 1);
    await loads(1);
    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'sdk-cli', [THREE]: 'sdk-cli', [FOUR]: 'cli' });

    addThreads(zedDb(zed), { session: TWO }, { session: THREE });
    deleteThread(zedDb(zed), ONE);
    wait();
    goOn(TWO, 1);
    goOn(ONE, 2);
    await loads(2);
    const expected = { [ONE]: 'sdk-cli', [TWO]: 'zed', [THREE]: 'zed', [FOUR]: 'cli' };
    expect(await surfaces()).toEqual(expected);

    await expectSameAsRebuilt();
    expect(await surfaces()).toEqual(expected);
  });
});

describe('a pass without a change in the list', () => {
  const aboutClients = (statements: string[]): string[] => statements.filter((sql) => /session_clients|surface/.test(sql));

  it.each([false, true])('runs no SQL for it (Zed folder: %s)', async (hasZed) => {
    converse(ONE);
    await loads(1);
    if (hasZed) {
      addThreads(zedDb(zed), { session: ONE });
      expect(aboutClients(await sqlOfPass())).not.toEqual([]);
      expect(await surfaces()).toEqual({ [ONE]: 'zed' });
    }

    const quiet = await sqlOfPass();
    expect(quiet).not.toEqual([]);
    expect(aboutClients(quiet)).toEqual([]);
    if (hasZed) {
      addThreads(zedDb(zed), { session: TWO, agent: 'another-acp' });
      wait();
      expect(await sqlOfPass()).toEqual(quiet);
    }

    const connector = server.connectors.find((c) => c.id === 'claude-code')!;
    const { sessionClients } = connector;
    expect(sessionClients).toBeDefined();
    connector.sessionClients = undefined;
    try {
      expect(await sqlOfPass()).toEqual(quiet);
    } finally {
      connector.sessionClients = sessionClients;
    }
  });
});

describe('the databases of Zed', () => {
  it('of all channels count, also beside one without the table, but not the global one', async () => {
    const channels = ['dev', 'nightly', 'preview', 'stable', 'global'];
    channels.forEach((channel, i) => {
      converse(sid(i));
      addThreads(zedDb(zed, channel), { session: sid(i) });
    });
    await loads(channels.length);
    const all = { [sid(0)]: 'zed', [sid(1)]: 'zed', [sid(2)]: 'zed', [sid(3)]: 'zed', [sid(4)]: 'sdk-cli' };
    expect(await surfaces()).toEqual(all);

    for (const old of ['dev', 'stable']) execZed(zedDb(zed, old), 'DROP TABLE sidebar_threads', 'CREATE TABLE workspaces (id INTEGER)');
    wait();
    await derives();
    expect(await surfaces()).toEqual({ ...all, [sid(0)]: 'sdk-cli', [sid(3)]: 'sdk-cli' });
  });

  it('are in the home folder when ZED_DATA_DIR starts with "~/"', async () => {
    converse(ONE);
    const elsewhere = join(sandboxHome(), 'zed-elsewhere');
    addThreads(zedDb(elsewhere), { session: ONE });
    process.env.ZED_DATA_DIR = '~/zed-elsewhere';
    try {
      await loads(1);
      expect(await surfaces()).toEqual({ [ONE]: 'zed' });
    } finally {
      process.env.ZED_DATA_DIR = zed;
      rmSync(elsewhere, { recursive: true });
    }
  });

  it('may be missing, from the start or later', async () => {
    for (const id of [ONE, TWO]) converse(id);
    converse(THREE, 'cli');
    const recorded = { [ONE]: 'sdk-cli', [TWO]: 'sdk-cli', [THREE]: 'cli' };
    await loads(3);
    expect(await surfaces()).toEqual(recorded);
    expect(existsSync(zed)).toBe(false);

    addThreads(zedDb(zed), { session: ONE });
    await derives();
    expect(await surfaces()).toEqual({ ...recorded, [ONE]: 'zed' });
    rmSync(zed, { recursive: true });
    wait();
    await derives();
    expect(await surfaces()).toEqual(recorded);
  });

  it('are read while Zed runs, without a change to its folder or a word of it in the index', async () => {
    const MARKER = 'quokkaberry';
    for (const id of [ONE, TWO]) converse(id);
    addThreads(zedDb(zed), { session: ONE, title: `${MARKER} one` });
    const closed = filesIn(zed);
    await loads(2);
    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'sdk-cli' });
    expect(filesIn(zed)).toEqual(closed);

    writer = await startWriter(zedDb(zed));
    await writer.exec(threadSql({ session: TWO, title: `${MARKER} two` }));
    const open = filesIn(zed);
    expect(Object.keys(open).filter((path) => path.endsWith('-wal'))).toHaveLength(1);
    wait();
    await derives();
    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'zed' });
    expect(filesIn(zed)).toEqual(open);

    const tables = await rows(`SELECT format('"{}"."{}"."{}"', database_name, schema_name, table_name) AS name FROM duckdb_tables()`);
    expect(tables.map((t) => t.name)).toContain('"index"."main"."sessions"');
    for (const { name } of tables) {
      expect(JSON.stringify(await rows(`SELECT t::VARCHAR AS line FROM ${String(name)} t`)), String(name)).not.toContain(MARKER);
    }
    // Windows lets nobody read the index file while it is open, and the next start opens it only for its first query.
    await restart();
    const state = envDir('CLAUDESCOPE_HOME');
    const kept = readdirSync(state, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
    expect(kept).toContain(join(state, 'index.duckdb'));
    expect(kept.filter((path) => readFileSync(path).includes(MARKER))).toEqual([]);
  });
});

describe('while the database of Zed cannot be read', () => {
  const db = zedDb(zed);
  // Every failure ends in one place. Only whether the database could be found before it matters after a restart.
  const breaks: [string, boolean, restarts: boolean[], () => () => void][] = [
    ['it is corrupt', true, [false, true], () => {
      const original = readFileSync(db);
      writeFileSync(db, 'not a database '.repeat(500));
      return () => writeFileSync(db, original);
    }],
    ['access to it is denied', chmodStopsReads, [false], () => {
      lock(db);
      // chmod alone does not tell that there is something to read again.
      const { atime, mtimeMs } = statSync(db);
      utimesSync(db, atime, mtimeMs / 1000 + 5);
      return unlock;
    }],
    ['access to its folder is denied', chmodStopsReads, [false, true], () => {
      lock(dirname(db));
      return unlock;
    }],
    ['access to the folder of all channels is denied', chmodStopsReads, [false], () => {
      lock(dirname(dirname(db)));
      return unlock;
    }],
  ];
  const cases = breaks.flatMap(([name, can, withRestart, damage]) => withRestart.map((restarts) => ({ name, can, damage, restarts })));

  for (const { name, can, damage, restarts } of cases) it.skipIf(!can)(`because ${name}, sessions keep "zed" (restarts meanwhile: ${restarts})`, async () => {
    for (const id of [ONE, TWO]) converse(id);
    addThreads(db, { session: ONE });
    await loads(2);
    const kept = { [ONE]: 'zed', [TWO]: 'sdk-cli' };
    expect(await surfaces()).toEqual(kept);

    const repair = damage();
    wait();
    if (restarts) await restart();
    await pass();
    await idles();
    expect(await surfaces()).toEqual(kept);

    wait();
    for (const id of [ONE, TWO]) goOn(id, 1);
    converse(THREE);
    await loads(3);
    expect(await surfaces()).toEqual({ ...kept, [THREE]: 'sdk-cli' });

    repair();
    addThreads(db, { session: THREE });
    deleteThread(db, ONE);
    wait();
    await derives();
    expect(await surfaces()).toEqual({ [ONE]: 'sdk-cli', [TWO]: 'sdk-cli', [THREE]: 'zed' });
  });
});

describe('a row that does not agree with the list', () => {
  it('is repaired after a restart, without reading a transcript', async () => {
    for (const id of [ONE, TWO]) converse(id);
    converse(THREE, 'cli');
    addThreads(zedDb(zed), { session: ONE }, { session: THREE });
    await loads(3);
    const right = { [ONE]: 'zed', [TWO]: 'sdk-cli', [THREE]: 'cli' };
    expect(await surfaces()).toEqual(right);

    await rows(`UPDATE sessions SET surface = CASE WHEN id = '${ONE}' THEN 'sdk-cli' ELSE 'zed' END`);
    await restart();
    await loads(0);
    expect(await surfaces()).toEqual(right);
  });

  it('is repaired when Zed listed the session while the app did not run', async () => {
    for (const id of [ONE, TWO]) converse(id);
    await loads(2);
    addThreads(zedDb(zed), { session: ONE });
    await restart();
    await loads(0);
    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'sdk-cli' });
  });

  it.each([false, true])('is repaired after a pass that stopped while it applied the list (restarts: %s)', async (restarts) => {
    for (const id of [ONE, TWO]) converse(id);
    await loads(2);
    addThreads(zedDb(zed), { session: ONE });
    await passWithFailedWrite(/UPDATE sessions SET surface/, async () => {
      await expect(server.reindex()).rejects.toThrow('injected write failure');
    });

    if (restarts) await restart();
    await loads(0);
    expect(await surfaces()).toEqual({ [ONE]: 'zed', [TWO]: 'sdk-cli' });
  });

  it('is repaired in the same process when a write failed and the list then goes back', async () => {
    for (const id of [ONE, TWO]) converse(id);
    addThreads(zedDb(zed), { session: TWO });
    await loads(2);
    const right = { [ONE]: 'sdk-cli', [TWO]: 'zed' };
    expect(await surfaces()).toEqual(right);
    const stored = await storedList();

    let stops = 0;
    for (; ; stops++) {
      addThreads(zedDb(zed), { session: ONE });
      deleteThread(zedDb(zed), TWO);
      wait();
      if (!(await passThatStopsAt(stops))) break;

      deleteThread(zedDb(zed), ONE);
      addThreads(zedDb(zed), { session: TWO });
      wait();
      await loads(0);
      expect(await surfaces(), `failed at write ${stops}`).toEqual(right);
      expect(await storedList(), `failed at write ${stops}`).toEqual(stored);
      for (const id of [ONE, TWO]) goOn(id, stops + 1);
      await loads(2);
      expect(await surfaces(), `failed at write ${stops}, then new lines`).toEqual(right);
    }
    expect(stops).toBeGreaterThan(1);
  });

  it.each([false, true])('loses no session and no title, whichever write the process stops at (first pass after a restart: %s)', async (restarts) => {
    for (const id of [ONE, TWO]) converse(id);
    putLines(transcriptOf(THREE), [...turn(THREE, 0), { type: 'ai-title', sessionId: THREE, aiTitle: 'A stored title' }]);
    addThreads(zedDb(zed), { session: TWO }, { session: THREE });
    await loads(3);
    const rest = (): Promise<unknown> => rows('SELECT * EXCLUDE (surface) FROM sessions ORDER BY id');
    const complete = await rest();
    expect(await rows('SELECT title FROM sessions ORDER BY id')).toEqual([{ title: 'prompt 0' }, { title: 'prompt 0' }, { title: 'A stored title' }]);

    let stops = 0;
    for (let listed = TWO; ; stops++) {
      const left = listed;
      listed = listed === ONE ? TWO : ONE;
      deleteThread(zedDb(zed), left);
      addThreads(zedDb(zed), { session: listed });
      wait();
      if (restarts) await restart();
      // Opens the index, so that only the writes of the pass are counted.
      expect(await rest()).toEqual(complete);

      const stopped = await passThatStopsAt(stops);
      expect(await rest(), `stopped at write ${stops}`).toEqual(complete);
      if (stopped) await restart();
      await loads(0);
      expect(await rest(), `stopped at write ${stops}`).toEqual(complete);
      expect(await surfaces(), `stopped at write ${stops}`).toEqual({ [left]: 'sdk-cli', [listed]: 'zed', [THREE]: 'zed' });
      if (!stopped) break;
    }
    expect(stops).toBeGreaterThan(1);
  });
});
