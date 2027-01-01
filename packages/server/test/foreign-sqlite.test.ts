import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { filesIn, startWriter, type Writer } from './antigravity-summaries-fixture.js';
import { envDir } from './golden-fixtures/shared.js';

const { readForeignDatabase } = await import('../src/connectors/foreign-sqlite.js');

const work = mkdtempSync(join(tmpdir(), 'claudescope-foreign-'));
const cacheDir = join(envDir('CLAUDESCOPE_HOME'), 'cache');
let n = 0;
let dir: string;
let path: string;
let writers: Writer[] = [];

beforeEach(() => {
  dir = join(work, `app-${++n}`);
  mkdirSync(dir);
  path = join(dir, 'list #1.db');
});
afterEach(async () => {
  await Promise.all(writers.splice(0).map((w) => w.close().catch(() => {})));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

const TABLE = 'CREATE TABLE IF NOT EXISTS t (name text)';
const insert = (name: string): string => `INSERT INTO t VALUES ('${name}')`;
const names = (db: DatabaseSync): unknown[] => db.prepare('SELECT name FROM t ORDER BY rowid').all().map((r) => r.name);
const beside = (suffix: string): boolean => existsSync(`${path}${suffix}`);
const copies = (): string[] => (existsSync(cacheDir) ? readdirSync(cacheDir) : []);

async function open(at = path): Promise<Writer> {
  const writer = await startWriter(at);
  writers.push(writer);
  return writer;
}
function closed(mode: 'WAL' | 'DELETE'): void {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=${mode}; ${TABLE}; ${insert('first')}; ${insert('second')}`);
  db.close();
}

const states: Record<string, () => Promise<void>> = {
  'the app runs and has the newest rows only in the log': async () => {
    closed('WAL');
    const db = new DatabaseSync(path);
    db.exec("DELETE FROM t WHERE name = 'second'");
    db.close();
    const writer = await open();
    await writer.exec(insert('second'));
    expect([beside('-wal'), beside('-shm')]).toEqual([true, true]);
  },
  'the app runs and has only created it': async () => {
    const writer = await open();
    await writer.exec(`${TABLE}; ${insert('first')}; ${insert('second')}`);
    expect([beside('-wal'), beside('-shm')]).toEqual([true, true]);
  },
  'the app runs and has written nothing since its start': async () => {
    closed('WAL');
    const writer = await open();
    await writer.exec('SELECT count(*) FROM t');
    expect([beside('-wal'), beside('-shm')]).toEqual([true, true]);
  },
  'the app crashed': async () => {
    const writer = await open();
    await writer.exec(`${TABLE}; ${insert('first')}; ${insert('second')}`);
    writers = [];
    await writer.kill();
    expect([beside('-wal'), beside('-shm')]).toEqual([true, true]);
  },
  'the app is closed': async () => {
    closed('WAL');
    expect([beside('-wal'), beside('-shm')]).toEqual([false, false]);
  },
  'only the log is beside it': async () => {
    const elsewhere = join(work, `origin-${n}.db`);
    const writer = await open(elsewhere);
    await writer.exec(`${TABLE}; ${insert('first')}; ${insert('second')}`);
    for (const suffix of ['', '-wal']) copyFileSync(`${elsewhere}${suffix}`, `${path}${suffix}`);
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
  },
  'only an empty log is beside it': async () => {
    closed('WAL');
    writeFileSync(`${path}-wal`, '');
  },
  'it has a rollback journal': async () => {
    closed('DELETE');
  },
};

describe.each(Object.entries(states))('when %s', (_, arrange) => {
  beforeEach(arrange);

  it('reads every row, and leaves the folder and the cache as they were', async () => {
    const before = filesIn(dir);
    for (let i = 0; i < 2; i++) expect(readForeignDatabase(path, names)).toEqual(['first', 'second']);
    expect(filesIn(dir)).toEqual(before);
    expect(copies()).toEqual([]);
  });

  it('passes on what the reader throws, and leaves the folder and the cache as they were', async () => {
    const before = filesIn(dir);
    const failure = new Error('the reader failed');
    const read = (db: DatabaseSync): never => {
      names(db);
      throw failure;
    };
    expect(() => readForeignDatabase(path, read)).toThrow(failure);
    expect(filesIn(dir)).toEqual(before);
    expect(copies()).toEqual([]);
  });

  it('gives the reader a copy', () => {
    const opened = readForeignDatabase(path, (db) => realpathSync(String(db.prepare('PRAGMA database_list').get()!.file)));
    expect(dirname(dirname(opened))).toBe(realpathSync(cacheDir));
  });

  it('refuses to write', async () => {
    const before = filesIn(dir);
    expect(() => readForeignDatabase(path, (db) => db.exec(insert('ours')))).toThrow();
    expect(filesIn(dir)).toEqual(before);
    expect(copies()).toEqual([]);
  });
});

it('sees a row that the running app adds between two reads, but not before it is committed', async () => {
  const writer = await open();
  await writer.exec(`${TABLE}; ${insert('first')}`);
  expect(readForeignDatabase(path, names)).toEqual(['first']);
  await writer.exec(`BEGIN IMMEDIATE; ${insert('second')}`);
  expect(readForeignDatabase(path, names)).toEqual(['first']);
  await writer.exec('COMMIT');
  const before = filesIn(dir);
  expect(readForeignDatabase(path, names)).toEqual(['first', 'second']);
  expect(filesIn(dir)).toEqual(before);
});

it('gives only the committed rows while a transaction of the running app is partly in the main file', async () => {
  const writer = await open();
  await writer.exec(
    `PRAGMA journal_mode=DELETE; PRAGMA cache_size=2; ${TABLE};
     WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
     INSERT INTO t SELECT 'committed ' || printf('%0500d', i) FROM n`,
  );
  const kinds = (db: DatabaseSync): unknown[] =>
    db.prepare("SELECT substr(name, 1, instr(name, ' ') - 1) AS kind, count(*) AS n FROM t GROUP BY kind").all().map((r) => [r.kind, r.n]);
  const kindsOnDisk = (): boolean[] => ['committed 0', 'unfinished 0'].map((kind) => readFileSync(path, 'latin1').includes(kind));
  expect(kindsOnDisk()).toEqual([true, false]);

  await writer.exec("BEGIN; UPDATE t SET name = replace(name, 'committed', 'unfinished')");
  const before = filesIn(dir);
  expect(kindsOnDisk()[1]).toBe(true);
  expect(statSync(`${path}-journal`).size).toBeGreaterThan(0);

  for (let i = 0; i < 2; i++) expect(readForeignDatabase(path, kinds)).toEqual([['committed', 200]]);

  expect(filesIn(dir)).toEqual(before);
  expect(copies()).toEqual([]);
  await writer.exec('COMMIT');
  expect(readForeignDatabase(path, kinds)).toEqual([['unfinished', 200]]);
});

it('removes a copy that a killed process left more than an hour ago, and nothing else of the cache', () => {
  closed('WAL');
  const minutesOld = { 'db-copy-old': 61, 'db-copy-recent': 59, 'other-old': 61 };
  for (const [name, minutes] of Object.entries(minutesOld)) {
    mkdirSync(join(cacheDir, name), { recursive: true });
    writeFileSync(join(cacheDir, name, 'copy.db'), 'x');
    const time = Date.now() / 1000 - minutes * 60;
    utimesSync(join(cacheDir, name), time, time);
  }
  try {
    expect(readForeignDatabase(path, names)).toEqual(['first', 'second']);
    expect(copies().sort()).toEqual(['db-copy-recent', 'other-old']);
    expect(readdirSync(join(cacheDir, 'db-copy-recent'))).toEqual(['copy.db']);
  } finally {
    for (const name of Object.keys(minutesOld)) rmSync(join(cacheDir, name), { recursive: true, force: true });
  }
});

it('does not hold back the running app', async () => {
  const writer = await open();
  await writer.exec(`${TABLE}; ${insert('first')}`);
  readForeignDatabase(path, names);
  await writer.exec(`${insert('second')}; PRAGMA wal_checkpoint(TRUNCATE)`);
  expect(statSync(`${path}-wal`).size).toBe(0);
  expect(readForeignDatabase(path, names)).toEqual(['first', 'second']);
});

const garbage = 'not a database, but long enough to hold a header '.repeat(100);
it.each([
  ['missing', () => {}],
  ['not a database', () => writeFileSync(path, garbage)],
  ['empty', () => writeFileSync(path, '')],
])('throws and creates nothing when the file is %s', (_, arrange) => {
  arrange();
  const before = filesIn(dir);
  expect(() => readForeignDatabase(path, names)).toThrow();
  expect(filesIn(dir)).toEqual(before);
  expect(copies()).toEqual([]);
});

// SQLite opens or deletes a log or a journal that it finds, whatever the database itself says.
describe.each(['-wal', '-journal'])('with a %s file that does not belong to it', (suffix) => {
  it.each([
    ['not a database', () => writeFileSync(path, garbage)],
    ['empty', () => writeFileSync(path, '')],
    ['one with a rollback journal', () => closed('DELETE')],
  ])('the folder stays as it was when the database is %s', async (_, arrange) => {
    arrange();
    const elsewhere = join(work, `log-${n}.db`);
    const writer = await open(elsewhere);
    await writer.exec(`${TABLE}; ${insert('other')}`);
    copyFileSync(`${elsewhere}-wal`, `${path}${suffix}`);
    const before = filesIn(dir);
    try {
      readForeignDatabase(path, names);
    } catch {}
    expect(filesIn(dir)).toEqual(before);
    expect(copies()).toEqual([]);
  });
});
