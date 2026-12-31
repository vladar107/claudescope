import { afterAll, afterEach, beforeEach, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DuckDBConnection } from '@duckdb/node-api';
import { findSecrets, type SessionMeta, type SessionSecret } from '@claudescope/shared';
import { githubToken } from '../../shared/test/fake-secrets.js';
import type { AgentConnector } from '../src/connectors/types.js';
import { bootApp, reload, scanAll, type App, type Row } from './index-upgrade-fixture.js';
import { jsonl } from './helpers.js';
import { mirrorRoot } from './mirror-fixture.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const root = mkdtempSync(join(tmpdir(), 'claudescope-secrets-'));
export const M1 = randomUUID();

export let app: App;
let fresh: App | null = null;
export let work = '';
let worlds = 0;
let secretsModule: typeof import('../src/data/secrets/session-secrets.js');
const REST = {
  /** Seconds, for the times of the files and of their records. */
  clock: 0,
  /** The scan fails at a record that holds this text. */
  broken: null as string | null,
  onRecord: (_sessionId: string): void => {},
};
/** What a test changes. */
export const world = { ...REST };

export const file = (name: string, machine?: string): string =>
  join(machine ? mirrorRoot(join(work, 'home', 'mirror'), machine, 'claude-code') : join(work, 'projects'), 'enc-proj', `${name}.jsonl`);
function touch(path: string): void {
  world.clock += 1;
  utimesSync(path, 1000 + world.clock, 1000 + world.clock);
}
export function put(path: string, rows: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(rows));
  touch(path);
}
export function grow(path: string, ...rows: unknown[]): void {
  appendFileSync(path, jsonl(rows));
  touch(path);
}

export const line = (sessionId: string, uuid: string, role: 'user' | 'assistant', content: unknown, extra: object = {}): object => ({
  sessionId, cwd: '/tmp/proj', isSidechain: false, type: role, uuid, parentUuid: null, timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, world.clock++)).toISOString(),
  message: {
    role, content,
    ...(role === 'assistant' ? { id: `msg-${uuid}`, model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: 5 } } : {}),
  },
  ...extra,
});
export const prompt = (sessionId: string, uuid: string, text = `words of ${uuid}`): object => line(sessionId, uuid, 'user', text);

const patch = (connectors: readonly AgentConnector[]): void => {
  const claude = connectors.find((c) => c.id === 'claude-code')!;
  const { textsOf } = claude.secretScan;
  claude.secretScan = {
    ...claude.secretScan,
    textsOf: (record) => {
      world.onRecord((record as { sessionId: string }).sessionId);
      if (world.broken !== null && JSON.stringify(record).includes(world.broken)) throw new Error(`Malformed record near "${world.broken}"`);
      return textsOf(record);
    },
  };
};

const WHOLE = 600_000;
export async function boot(sliceMs = WHOLE): Promise<void> {
  app = await bootApp(sliceMs, patch);
  secretsModule = await import('../src/data/secrets/session-secrets.js');
}
export async function restart(sliceMs = WHOLE): Promise<void> {
  await app.close();
  await boot(sliceMs);
}
export async function settle(): Promise<void> {
  await reload(app);
  await scanAll(app);
}
export async function start(sliceMs = WHOLE): Promise<void> {
  await boot(sliceMs);
  await app.reindex();
  await scanAll(app);
}

export async function shown(id: string): Promise<{ scan: SessionMeta['secrets']; secrets: SessionSecret[] }> {
  const { withSecretScans, secretsOfSession } = secretsModule;
  const [meta] = await withSecretScans([{ id } as SessionMeta]);
  return { scan: meta!.secrets, secrets: await secretsOfSession(id) };
}
export const placesOf = async (id: string): Promise<string[]> => (await shown(id)).secrets.map((s) => `${s.uuid}: ${s.kind} in ${s.place}`);

export const withoutLinks = async (a: App): Promise<Record<string, Row[]>> => {
  const { meta, read_positions: _, ...tables } = await a.contents();
  return { ...tables, meta: meta!.filter((r) => r.key !== 'project_links' || r.value !== '[]') };
};
export async function freshBuild(): Promise<Record<string, Row[]>> {
  if (!fresh) {
    const { DUCKDB_PATH } = process.env;
    process.env.DUCKDB_PATH = join(work, 'fresh.duckdb');
    fresh = await bootApp(WHOLE);
    process.env.DUCKDB_PATH = DUCKDB_PATH;
  }
  await fresh.rebuildIndex();
  return withoutLinks(fresh);
}
export const expectFreshBuild = async (): Promise<void> => expect(await withoutLinks(app)).toEqual(await freshBuild());

/** The messages of the index that hold a secret which their session neither shows nor marks as not scanned. */
export async function hidden(): Promise<string[]> {
  const out: string[] = [];
  for (const { session_id: id } of await app.rows('SELECT DISTINCT session_id FROM events ORDER BY 1')) {
    const { scan, secrets } = await shown(String(id));
    if (scan?.notScanned) continue;
    const found = new Set(secrets.map((s) => `${s.uuid} ${s.masked}`));
    for (const { uuid, text } of await app.rows(`SELECT uuid, text_content AS text FROM events WHERE session_id = '${String(id)}' ORDER BY uuid`)) {
      for (const { masked } of findSecrets(String(text ?? ''))) if (!found.has(`${String(uuid)} ${masked}`)) out.push(`${String(id)}: ${String(uuid)}`);
    }
  }
  return out;
}
/** Gives each test an empty world, and closes what it opened. */
export function useScanWorlds(): void {
  beforeEach(() => {
    work = join(root, `w${++worlds}`);
    process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
    process.env.CLAUDESCOPE_HOME = join(work, 'home');
    process.env.DUCKDB_PATH = join(work, 'index.duckdb');
    Object.assign(world, REST);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    app.lifecycle.resetIndexerLifecycle();
    await app.close();
    await fresh?.close();
    fresh = null;
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
}

const run = DuckDBConnection.prototype.run;
const WRITE = /^\s*(INSERT|UPDATE|DELETE FROM (?!stage\.))/;

/** Runs a pass in which the write number `at` fails, and with `crash` every later statement too. Returns all writes. */
async function stoppedPass(at: number, crash: boolean): Promise<string[]> {
  const writes: string[] = [];
  let down = false;
  const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, sql, ...rest) {
    const fails = WRITE.test(String(sql)) && writes.push(String(sql).trim().replace(/\s+/g, ' ')) - 1 === at;
    if (fails && crash) down = true;
    return fails || down ? Promise.reject(new Error('stopped')) : run.call(this, sql, ...rest);
  });
  await app.reindex().catch(() => {});
  spy.mockRestore();
  return writes;
}

/** `reset` brings the app, running and at rest, to where the pass that stops begins. Only a crash needs a restart. */
export async function tryEveryWrite(reset: () => Promise<void>): Promise<void> {
  await start();
  await reset();
  // What follows the scans is not about secrets, and interrupted-load.integration.test.ts stops there too.
  const all = await stoppedPass(-1, false);
  const writes = all.slice(0, all.findLastIndex((w) => w.includes('secret_')) + 2);
  for (const table of ['INSERT INTO secret_findings', 'INSERT OR REPLACE INTO secret_scans']) {
    expect(writes.filter((w) => w.startsWith(table)).length, table).toBeGreaterThan(0);
  }
  const complete = await freshBuild();
  const clean: string[] = [];
  const check = async (label: string): Promise<void> => void clean.push(...(await hidden()).map((message) => `${label}: ${message}`));
  for (let at = 0; at < writes.length; at++) {
    for (const crash of [false, true]) {
      const label = `${crash ? 'crash' : 'failure'} at ${writes[at]!.slice(0, 120)}`;
      await reset();
      expect((await stoppedPass(at, crash))[at], label).toBe(writes[at]);
      if (crash) await restart();
      await check(label);
      await app.reindex().catch(() => {});
      await check(`${label}, then a pass`);
      app.expireFailedLoadBackoffForTests();
      await app.reindex();
      await settle();
      await check(`${label}, then settled`);
      expect(await withoutLinks(app), label).toEqual(complete);
    }
  }
  expect(clean, 'messages with a secret that their session shows as clean').toEqual([]);
}

/** Puts the files back as they were, lets a pass read them, and then changes them again. */
export const changing = (change: () => void): (() => Promise<void>) => {
  const old = [file('a'), file('b')].map((path) => ({ path, content: readFileSync(path), mtime: statSync(path).mtime }));
  const added = file('s');
  const from = world.clock;
  return async () => {
    rmSync(added, { force: true });
    for (const { path, content, mtime } of old) {
      writeFileSync(path, content);
      utimesSync(path, mtime, mtime);
    }
    await app.reindex();
    await scanAll(app);
    world.clock = from;
    change();
  };
};

export function writeTwoSessions(): void {
  put(file('a'), [prompt('a', 'a-1', githubToken()), prompt('a', 'a-2')]);
  put(file('b'), [prompt('b', 'b-1', githubToken(2))]);
}
