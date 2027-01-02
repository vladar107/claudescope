import { afterAll, afterEach, beforeEach, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentConnector } from '../src/connectors/types.js';
import { bootApp, type App, type Row } from './index-upgrade-fixture.js';
import { mirrorRoot } from './mirror-fixture.js';
import { jsonl, ts } from './helpers.js';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const root = mkdtempSync(join(tmpdir(), 'claudescope-added-'));
export const M1 = randomUUID();

export let app: App;
let fresh: App | null = null;
export let work = '';
let worlds = 0;
export let clock = 0;
const REST = {
  revision: 1,
  /** What DuckDB read since the last pass began: the name of a transcript, or the uuids or types of the added lines. */
  reads: [] as (string | string[])[],
  whileReading: (): void => {},
};
/** What a test changes. */
export const world = { ...REST };

export const file = (name: string, machine?: string): string =>
  join(machine ? mirrorRoot(join(work, 'home', 'mirror'), machine, 'claude-code') : join(work, 'projects'), 'enc-proj', `${name}.jsonl`);
export const cacheDir = (): string => join(work, 'home', 'cache', 'claude-code');
export const cached = (): string[] => (existsSync(cacheDir()) ? readdirSync(cacheDir()) : []);

export function touch(path: string): void {
  clock += 1;
  utimesSync(path, 1000 + clock, 1000 + clock);
}
export function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  touch(path);
}
export const put = (path: string, rows: unknown[]): void => write(path, jsonl(rows));
export function append(path: string, content: string | Buffer): void {
  appendFileSync(path, content);
  touch(path);
}
export const grow = (path: string, ...rows: unknown[]): void => append(path, jsonl(rows));

interface Turn { edit?: string; call?: string; out?: number; text?: string; extra?: object }
export const reply = (sessionId: string, uuid: string, { edit, call = `msg-${uuid}`, out = 5, text = `reply ${uuid}`, extra }: Turn = {}): object => ({
  sessionId, cwd: '/tmp/proj', isSidechain: false, type: 'assistant', uuid, parentUuid: null, timestamp: ts(clock++ % 60),
  message: {
    role: 'assistant', id: call, model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: out },
    content: [edit ? { type: 'tool_use', id: `call-${uuid}`, name: 'Edit', input: { file_path: edit, old_string: 'one', new_string: 'one\ntwo' } } : { type: 'text', text }],
  },
  ...extra,
});
export const prompt = (sessionId: string, uuid: string, text: string, extra: object = {}): object => ({
  sessionId, cwd: '/tmp/proj', isSidechain: false, type: 'user', uuid, parentUuid: null, timestamp: ts(clock++ % 60), message: { role: 'user', content: text }, ...extra,
});
export const queued = (sessionId: string, uuid: string, text: unknown, attachment: object = {}): object => ({
  sessionId, cwd: '/tmp/proj', isSidechain: false, type: 'attachment', uuid, parentUuid: null, timestamp: ts(0), attachment: { type: 'queued_command', prompt: text, ...attachment },
});
export const title = (aiTitle: string, sessionId = 'a'): object => ({ type: 'ai-title', sessionId, aiTitle });
export const custom = (customTitle: string): object => ({ type: 'custom-title', sessionId: 'a', customTitle });
export const pr = (n: number): object => ({ type: 'pr-link', sessionId: 'a', prNumber: n, prRepository: 'acme/app', prUrl: `https://github.com/acme/app/pull/${n}`, timestamp: ts(9) });

const patch = (connectors: readonly AgentConnector[]): void => {
  const c = connectors.find(({ id }) => id === 'claude-code')!;
  c.indexRevision += world.revision - 1;
  const transcript = c.transcriptSql!.bind(c);
  c.transcriptSql = (path) => {
    const added = path.startsWith(cacheDir());
    const lines = (): string[] => readFileSync(path, 'utf8').split('\n').flatMap((l) => {
      try {
        const row = JSON.parse(l) as { uuid?: string; type: string };
        return [row.uuid ?? row.type];
      } catch {
        return [];
      }
    });
    world.reads.push(added ? lines() : path.slice(path.lastIndexOf('enc-proj') + 9, -'.jsonl'.length));
    world.whileReading();
    return transcript(path);
  };
};

export async function boot(): Promise<void> {
  app = await bootApp(600_000, patch);
}
export async function start(): Promise<void> {
  put(file('other'), [prompt('other', 'o-1', 'unrelated')]);
  await boot();
  await app.reindex();
}
export async function restart(): Promise<void> {
  await app.close();
  await boot();
}

// Where a transcript was read to is no content of the index, and an empty list of project links means none.
export const contentsOf = async (a: App): Promise<Record<string, Row[]>> => {
  const { meta, read_positions: _, ...tables } = await a.contents();
  return { ...tables, meta: meta!.filter((r) => !(r.key === 'project_links' && r.value === '[]') && !String(r.key).startsWith('index_revision')) };
};
export async function freshBuild(): Promise<Record<string, Row[]>> {
  if (!fresh) {
    const { DUCKDB_PATH } = process.env;
    process.env.DUCKDB_PATH = join(work, 'fresh.duckdb');
    fresh = await bootApp(0);
    process.env.DUCKDB_PATH = DUCKDB_PATH;
  }
  await fresh.rebuildIndex();
  return contentsOf(fresh);
}

/** Runs a pass and checks what DuckDB read in it. */
export async function passReads(...expected: (string | string[])[]): Promise<void> {
  world.reads = [];
  await app.reindex();
  expect(world.reads).toEqual(expected);
  expect(cached()).toEqual([]);
}
/** The same, and checks that the index equals a fresh build. */
export async function pass(...expected: (string | string[])[]): Promise<void> {
  await passReads(...expected);
  expect(await contentsOf(app)).toEqual(await freshBuild());
}
export const uuidsOf = async (session: string): Promise<unknown[]> =>
  (await app.rows(`SELECT uuid FROM events WHERE session_id = '${session}' ORDER BY uuid`)).map((r) => r.uuid);

/** Gives each test an empty world, and closes what it opened. */
export function useAddedLinesWorlds(): void {
  beforeEach(() => {
    work = join(root, `w${++worlds}`);
    process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
    process.env.CLAUDESCOPE_HOME = join(work, 'home');
    process.env.DUCKDB_PATH = join(work, 'index.duckdb');
    Object.assign(world, REST, { reads: [] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await fresh?.close();
    fresh = null;
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
}
