import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { compactIndex, hasLostSpace } from '../src/db/compact.js';
import { githubToken } from '../../shared/test/fake-secrets.js';
import { sandboxUser, writeWorld } from './golden-fixtures/index.js';
import { envDir, putLines } from './golden-fixtures/shared.js';
import { bootApp, OLD_SEARCH_SCHEMA, scanAll, writeOldSearchIndex, type App, type Row } from './index-upgrade-fixture.js';

sandboxUser();
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// The quote has to survive the SQL that names the copy.
const root = mkdtempSync(join(tmpdir(), `claudescope-compact'-`));
const PARTS = ['', '.wal', '.compact', '.compact.wal'];
const LOCK_HOLDER = fileURLToPath(new URL('./duckdb-lock-holder.mjs', import.meta.url));
const FULL_DISK = 'IO Error: Could not write file "index.duckdb": No space left on device';

let old: string;
let oldState: Record<string, Row[]>;
let app: App | undefined;
let copies = 0;

async function start(path: string): Promise<App> {
  process.env.DUCKDB_PATH = path;
  app = await bootApp(600_000);
  return app;
}

async function stop(): Promise<void> {
  await app?.close();
  app = undefined;
}

/** A closed index as 0.34 left it, with the files that lie next to it. */
function oldIndex(from = old): string {
  const path = join(root, `index-${++copies}.duckdb`);
  for (const part of PARTS) if (existsSync(from + part)) copyFileSync(from + part, path + part);
  return path;
}

/** Every row, definition and key of the index, without the tables of the new search index. */
async function stateOf(of: App): Promise<Record<string, Row[]>> {
  const own = `database_name = current_database() AND schema_name = 'main' AND NOT starts_with(table_name, 'search_')`;
  const rows = Object.entries(await of.contents()).filter(([name]) => !name.startsWith('search_'));
  return {
    ...Object.fromEntries(rows),
    indexedAt: await of.rows('SELECT path, indexed_at FROM files ORDER BY path'),
    tableDdl: await of.rows(`SELECT table_name, sql FROM duckdb_tables() WHERE ${own} ORDER BY ALL`),
    indexDdl: await of.rows(`SELECT index_name, sql FROM duckdb_indexes() WHERE ${own} ORDER BY ALL`),
    keys: await of.rows(`
      SELECT table_name, constraint_column_names::VARCHAR AS columns FROM duckdb_constraints()
      WHERE ${own} AND constraint_type = 'PRIMARY KEY' ORDER BY ALL`),
  };
}

const partialCopy = (path: string): string[] => ['.compact', '.compact.wal'].filter((part) => existsSync(path + part));
const isSmall = (path: string): boolean => statSync(path).size < statSync(old).size * 0.75;
/** What the next start of a stopped compaction depends on: it deletes a partial copy without a look into it. */
const leftBehind = (path: string): string =>
  JSON.stringify([...['', '.wal'].map((part) => existsSync(path + part) && createHash('sha256').update(readFileSync(path + part)).digest('hex')), partialCopy(path)]);
const fileId = (path: string): bigint => statSync(path, { bigint: true }).ino;

async function expectCompacted(path: string, label = path): Promise<void> {
  const opened = await start(path);
  expect(await stateOf(opened), label).toEqual(oldState);
  expect(await opened.rows(OLD_SEARCH_SCHEMA), label).toEqual([]);
  await stop();
  expect(partialCopy(path), label).toEqual([]);
}

/** Calls `before` with the number and the text of each statement that any connection runs. */
function onStatement(before: (n: number, sql: string) => void): () => void {
  const run = DuckDBConnection.prototype.run;
  let count = 0;
  const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(function (this: DuckDBConnection, ...args) {
    before(++count, String(args[0]));
    return run.apply(this, args);
  });
  return () => spy.mockRestore();
}

const warnings = (): string => vi.mocked(console.warn).mock.calls.map((c) => c.join(' ')).join('\n');

beforeAll(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  writeWorld();
  putLines(join(envDir('CLAUDE_PROJECTS_DIR'), 'enc-leak', 'leak.jsonl'), [
    { type: 'user', uuid: 'leak-1', parentUuid: null, sessionId: 'leak', timestamp: '2026-07-01T10:00:00.000Z', cwd: '/tmp/leak', isSidechain: false, message: { role: 'user', content: githubToken() } },
  ]);
  old = join(root, 'old.duckdb');
  const built = await start(old);
  await built.reindex();
  await scanAll(built);
  await writeOldSearchIndex(built);
  oldState = await stateOf(built);
  await stop();
  expect(Object.keys(oldState).filter((name) => oldState[name]!.length === 0)).toEqual([]);
});

afterEach(async () => {
  await stop();
  vi.doUnmock('node:fs');
  vi.mocked(console.warn).mockClear();
});

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('an index with the search index of 0.34', () => {
  it('gives its lost space back at the first start only, with the same rows, definitions and keys', async () => {
    const path = oldIndex();
    await expectCompacted(path);
    expect(isSmall(path)).toBe(true);
    const id = fileId(path);

    await expectCompacted(path);
    expect(fileId(path)).toBe(id);
  });

  it('keeps the rows that a killed daemon left in the write-ahead log', async () => {
    const path = oldIndex();
    const instance = await DuckDBInstance.create(path);
    const conn = await instance.connect();
    await conn.run('PRAGMA disable_checkpoint_on_shutdown');
    await conn.run(`INSERT INTO meta (key, value) VALUES ('only-in-log', 'yes')`);
    conn.disconnectSync();
    instance.closeSync();
    expect(existsSync(`${path}.wal`)).toBe(true);

    const opened = await start(path);
    expect(await opened.rows(`SELECT value FROM meta WHERE key = 'only-in-log'`)).toEqual([{ value: 'yes' }]);
    await opened.run(`DELETE FROM meta WHERE key = 'only-in-log'`);
    await stop();
    await expectCompacted(path);
  });

  it('is also migrated when its schema is older', async () => {
    const path = oldIndex();
    const instance = await DuckDBInstance.create(path);
    const conn = await instance.connect();
    await conn.run('ALTER TABLE sessions DROP COLUMN surface');
    await conn.run('DROP TABLE shadowed_sessions');
    await conn.run(`UPDATE meta SET value = 'another-version' WHERE key = 'schema_signature'`);
    conn.disconnectSync();
    instance.closeSync();

    const opened = await start(path);
    const state = await stateOf(opened);
    expect(await opened.rows(OLD_SEARCH_SCHEMA)).toEqual([]);
    expect(await opened.outdated()).toEqual(oldState.files!.map((f) => String(f.path)).sort());
    expect({ ...state, indexedAt: [] }).toEqual({
      ...oldState,
      sessions: oldState.sessions!.map((s) => ({ ...s, surface: null })),
      shadowed_sessions: [],
      indexedAt: [],
    });
    expect(partialCopy(path)).toEqual([]);
    expect(warnings()).not.toContain('discarding');
  });

  it.skipIf(process.platform === 'win32')('stays behind a link', async () => {
    const target = oldIndex();
    const link = join(root, 'link.duckdb');
    symlinkSync(target, link);
    await expectCompacted(link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(isSmall(target)).toBe(true);
    expect(partialCopy(target)).toEqual([]);
  });

  // Windows cannot replace an open file, so there the lock has to go first.
  it.skipIf(process.platform === 'win32')('is locked for other processes until its copy takes its place', async () => {
    const path = oldIndex();
    const opened: { stdout: string; stderr: string }[] = [];
    vi.doMock('node:fs', async (original) => {
      const fs = await original<typeof import('node:fs')>();
      return {
        ...fs,
        renameSync: (from: string, to: string) => {
          if (from.endsWith('.compact')) {
            opened.push(spawnSync(process.execPath, [LOCK_HOLDER, path], { input: '', encoding: 'utf8', timeout: 30_000 }));
          }
          fs.renameSync(from, to);
        },
      };
    });
    await expectCompacted(path);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.stdout).toBe('');
    expect(opened[0]!.stderr).toContain('Could not set lock on file');
  });
});

describe('a compaction that a crash stopped', () => {
  it.each([
    ['unreadable', (path: string) => {
      writeFileSync(`${path}.compact`, 'half a block');
      writeFileSync(`${path}.compact.wal`, 'half a log');
    }],
    ['a readable database with the same tables', (path: string) => copyFileSync(old, `${path}.compact`)],
  ])('is completed by the next start when the partial copy is %s', async (_, leave) => {
    const path = oldIndex();
    leave(path);
    await expectCompacted(path);
    expect(isSmall(path)).toBe(true);
    expect(warnings()).not.toContain('discarding');
  });

  // Windows does not let an open database be copied.
  it.skipIf(process.platform === 'win32')('is completed by the next start wherever it stopped', async () => {
    const path = oldIndex();
    // A killed process leaves the files as they are between two statements, so a copy of them stands for the kill.
    const kills = new Map<string, { copy: string; label: string }>();
    const inst = await DuckDBInstance.create(path);
    const restore = onStatement((n) => {
      const left = leftBehind(path);
      if (!kills.has(left)) kills.set(left, { copy: oldIndex(path), label: `killed before statement ${n}` });
    });
    try {
      await compactIndex(inst, path);
    } finally {
      restore();
    }

    expect([...kills.values()].filter(({ copy }) => partialCopy(copy).length > 0).length).toBeGreaterThan(0);
    for (const { copy, label } of kills.values()) await expectCompacted(copy, label);
    await expectCompacted(path, 'killed after the last statement');
    expect(warnings()).not.toContain('discarding');
  });
});

describe('a compaction that fails', () => {
  /** How many statements the check runs, and the ones of the copy, taken from an index of its own. */
  async function statements(): Promise<{ check: number; copy: string[] }> {
    const path = oldIndex();
    const inst = await DuckDBInstance.create(path);
    const ran: string[] = [];
    const restore = onStatement((_, sql) => ran.push(sql));
    try {
      expect(await hasLostSpace(inst)).toBe(true);
      const check = ran.length;
      await compactIndex(inst, path);
      return { check, copy: ran.slice(check) };
    } finally {
      restore();
    }
  }

  async function expectOldInService(path: string, label: string): Promise<void> {
    const opened = await start(path);
    expect(await stateOf(opened), label).toEqual(oldState);
    expect(await opened.rows(OLD_SEARCH_SCHEMA), label).toHaveLength(1);
    expect(partialCopy(path), label).toEqual([]);
    await stop();
  }

  it('keeps the old index in service whichever kind of statement fails, and is tried again at each start', async () => {
    const { check, copy } = await statements();
    const kinds = copy.map((sql) => /^\s*((?:CREATE )?\w+)/.exec(sql)![1]!);
    expect(new Set(kinds)).toEqual(new Set(['SELECT', 'CHECKPOINT', 'ATTACH', 'USE', 'CREATE TABLE', 'INSERT', 'CREATE INDEX', 'DETACH']));
    const path = oldIndex();
    for (const [i, kind] of kinds.entries()) {
      // Between them lie only the same statements for other tables.
      if (i !== kinds.indexOf(kind) && i !== kinds.lastIndexOf(kind)) continue;
      const failing = check + 1 + i;
      const restore = onStatement((n) => {
        if (n === failing) throw new Error(FULL_DISK);
      });
      try {
        await expectOldInService(path, copy[i]!);
      } finally {
        restore();
      }
    }
    expect(warnings()).not.toContain('discarding');
    await expectCompacted(path);
  });

  it('never discards the old index when the disk stays full for the rest of the start', async () => {
    const { check } = await statements();
    const path = oldIndex();
    const restore = onStatement((n) => {
      if (n > check) throw new Error(FULL_DISK);
    });
    try {
      await (await start(path)).rows('SELECT 1').catch(() => {});
    } finally {
      restore();
    }
    await stop();
    expect(warnings()).not.toContain('discarding');
    await expectCompacted(path);
  });

  it('keeps the old index in service when the copy cannot take its place', async () => {
    const path = oldIndex();
    vi.doMock('node:fs', async (original) => ({
      ...(await original<typeof import('node:fs')>()),
      renameSync: () => {
        throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
      },
    }));
    await expectOldInService(path, 'rename');
    vi.doUnmock('node:fs');
    await expectCompacted(path);
  });
});

it('goes together with a discarded index', async () => {
  const path = oldIndex();
  for (const part of PARTS.slice(1)) writeFileSync(path + part, 'partial');
  (await start(path)).discard();
  expect(PARTS.filter((part) => existsSync(path + part))).toEqual([]);
});
