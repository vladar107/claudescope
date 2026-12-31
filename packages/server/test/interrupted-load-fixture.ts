import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DuckDBConnection } from '@duckdb/node-api';
import { bootApp, scanAll, type App, type Row } from './index-upgrade-fixture.js';
import { jsonl, ts } from './helpers.js';
import { githubToken } from '../../shared/test/fake-secrets.js';
import { mirrorRoot, sandboxEnv, writeMirrorMachine } from './mirror-fixture.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

export const box = sandboxEnv('claudescope-interrupted-');
export const [M1, M2] = [randomUUID(), randomUUID()].sort() as [string, string];

// Session s08 has a local file, a copy on another machine and maybe one on a third, and the load of its local file stops at write 8.
export const nameOf = (n: number, kind = 's'): string => `${kind}${String(n).padStart(2, '0')}`;
const fileIn = (root: string, name: string): string => join(root, 'enc-proj', `${name}.jsonl`);
export const local = (n: number): string => fileIn(box.localRoots['claude-code'], nameOf(n));
export const remote = (machine: string, n: number): string => fileIn(mirrorRoot(box.mirrorDir, machine, 'claude-code'), nameOf(n));

// Only the sessions that several machines have edit a file.
const session = (id: string, from: string, pr: number): object[] => {
  const base = (n: number): object => ({ sessionId: id, uuid: `${id}-${n}`, cwd: `/tmp/${from}`, isSidechain: false, parentUuid: null, timestamp: ts(n) });
  const edit = { type: 'tool_use', id: `call-${id}`, name: 'Write', input: { file_path: `/tmp/${from}.ts`, content: 'one' } };
  return [
    { type: 'ai-title', sessionId: id, aiTitle: `${id} of ${from}` },
    { type: 'pr-link', sessionId: id, prNumber: pr, prRepository: 'o/r', prUrl: `https://github.com/o/r/pull/${pr}` },
    { ...base(1), type: 'user', message: { role: 'user', content: `prompt ${from} ${githubToken(pr)}` } },
    { ...base(2), type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: pr } },
    {
      ...base(3), type: 'assistant',
      message: {
        id: `msg-${id}`, role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: pr },
        content: [id.startsWith('s') ? edit : { type: 'text', text: 'done' }],
      },
    },
  ];
};
const put = (path: string, rows: object[], mtime: number): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(rows));
  utimesSync(path, mtime, mtime);
};

export type Local = 'holds s' | 'holds x' | 'gone';
let count = 1;
export const each = <T>(fn: (n: number) => T): T[] => Array.from({ length: count }, (_, n) => fn(n));
export const setLocal = (n: number, state: Local): void => {
  if (state === 'gone') rmSync(local(n), { force: true });
  else if (state === 'holds s') put(local(n), session(nameOf(n), 'local', 1), 500);
  else put(local(n), session(nameOf(n, 'x'), 'local', 2), 600);
};
export const setLocals = (state: Local): void => void each((n) => setLocal(n, state));
const writeRemotes = (): void => {
  for (const m of [M1, M2]) writeMirrorMachine(box.mirrorDir, m);
  each((n) => {
    put(remote(M1, n), session(nameOf(n), 'm1', 3), 700);
    if (n % 4 === 0) put(remote(M2, n), session(nameOf(n), 'm2', 5), 700);
  });
};

export let app: App;
export const restart = async (): Promise<void> => {
  await app.close();
  app = await bootApp(600_000);
};

/** Runs passes until one finds nothing to do. A released copy may wait for the pass after its release. */
export async function settle(): Promise<void> {
  for (let n = 0; n < 4; n++) if ((await app.reindex()).reindexed === 0 && !app.hasOutdatedFiles()) return;
  throw new Error('the index does not come to rest');
}

type Contents = Record<string, Row[]>;
// An index that lost its last project link stores an empty list, a fresh one stores none.
export const contents = async (): Promise<Contents> => {
  const { meta, ...tables } = await app.contents();
  return { ...tables, meta: meta!.filter((r) => r.key !== 'project_links' || r.value !== '[]') };
};
export const expected = {} as Record<Local, Contents>;
const saved = (state: Local): string => join(box.work, `${state}.duckdb`);
/** Builds the index without local files, then one for each state of them, to compare with and to start from. */
export async function build(states: Local[]): Promise<void> {
  setLocals('gone');
  await app.rebuildIndex();
  for (const state of ['gone', ...states] as const) {
    if (state !== 'gone') await startWith('gone');
    setLocals(state);
    await settle();
    expected[state] = await contents();
    await app.close();
    copyFileSync(process.env.DUCKDB_PATH!, saved(state));
    app = await bootApp(600_000);
  }
}
export async function startWith(state: Local): Promise<void> {
  setLocals(state);
  await app.close();
  app.discard();
  copyFileSync(saved(state), process.env.DUCKDB_PATH!);
  app = await bootApp(600_000);
  expect(await app.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
}
const text = (value: unknown): string => JSON.stringify(value, (_, v: unknown) => (typeof v === 'bigint' ? String(v) : v));
export const rowsNaming = (tables: Contents, name: string): Contents =>
  Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows.filter((r) => text(r).includes(name))]));

/**
 * The wanted index with only those read positions that the other one has too. A file that lost its position is read
 * in full at its next change, but a wrong position would lose lines, so it still makes the two differ.
 */
export const maybeWithoutPositions = (want: Contents, found: Contents): Contents => {
  const present = new Set(found.read_positions!.map(text));
  return { ...want, read_positions: want.read_positions!.filter((r) => present.has(text(r))) };
};
export async function expectIndexOf(state: Local, writes: string[][]): Promise<void> {
  await settle();
  const found = await contents();
  const want = maybeWithoutPositions(expected[state], found);
  const wrong = each((n) => n).filter((n) => text(rowsNaming(found, nameOf(n))) !== text(rowsNaming(want, nameOf(n))));
  expect(wrong.map((n) => `write ${n}: ${writes[n]!.at(-1)}`), `sessions that differ with the local file: ${state}`).toEqual([]);
  expect(found).toEqual(want);
}

export const LOADED = /^INSERT OR REPLACE INTO files /;
export const RELEASED = /^UPDATE files SET mtime_ms = -1/;
const run = DuckDBConnection.prototype.run;
/**
 * Runs one pass in which the writes for local file n stop at its write `at(n)`, counted from its first one.
 * Returns all writes per file. The files after the stopped one still load, so that one pass tries every write.
 */
export async function stopPass(at: (n: number) => number, last = LOADED): Promise<string[][]> {
  const writes: string[][] = each(() => []);
  const done = new Set<number>();
  let current = -1;
  const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, sql, ...rest) {
    const statement = String(sql).trim();
    if (/^(INSERT|UPDATE|DELETE FROM (?!stage\.))/.test(statement)) {
      const named = each(local).findIndex((path) => statement.includes(path));
      if (named >= 0) current = named;
      if (current >= 0 && !done.has(current)) {
        const seen = writes[current]!.push(statement.replace(/\s+/g, ' ')) - 1;
        const stopped = seen === at(current);
        if (stopped || last.test(statement)) done.add(current);
        if (stopped) return Promise.reject(new Error('stopped'));
      }
    }
    return run.call(this, sql, ...rest);
  });
  await app.reindex().catch(() => {});
  spy.mockRestore();
  return writes;
}

/** Finds out how many writes a load has, and makes a session for each. */
export function useSessions(): void {
  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    put(fileIn(box.localRoots['claude-code'], 'other'), session('other', 'local', 9), 500);
    writeRemotes();
    setLocals('holds x');
    app = await bootApp(600_000);
    await app.reindex();
    await scanAll(app);
    setLocals('holds s');
    const [writes] = await stopPass(() => Infinity);
    expect(writes!.at(-1)).toMatch(LOADED);
    // One more, which stops at no write: a crash then comes right after the last one.
    count = writes!.length + 1;
    writeRemotes();
    await build(['holds s', 'holds x']);
  });
  beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    await app.close();
    rmSync(box.work, { recursive: true, force: true });
  });
}

/** Starts with the local files in one state, puts them in another, and stops the load of each at another write. */
export async function stopLoads(how: 'crash' | 'failure', before: Local, after: Local): Promise<string[][]> {
  await startWith(before);
  setLocals(after);
  if (how === 'crash') app.failNextFinalizeForTests();
  const writes = await stopPass((n) => n);
  const stopped = each((n) => n).filter((n) => writes[n]!.length === n + 1);
  expect(stopped.length).toBeGreaterThan(5);
  expect(writes.at(-1)!.at(-1)).toMatch(LOADED);
  return writes;
}
