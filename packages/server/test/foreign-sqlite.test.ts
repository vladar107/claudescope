import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { filesIn, startWriter, type Writer } from './antigravity-summaries-fixture.js';
import { closeDatabaseCopies } from './close-database-copies.js';
import { copying } from './database-copy-hook.js';
import { envDir } from './golden-fixtures/shared.js';

vi.mock('node:fs', async (original) => (await import('./database-copy-hook.js')).hookedFs(await original()));
vi.mock('node:child_process', async (original) => (await import('./database-copy-hook.js')).hookedChildProcess(await original()));

const { closeSharedCopies, readForeignDatabase, readSharedCopy, sharedCopyVersion } = await import('../src/connectors/foreign-sqlite.js');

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

describe('a shared copy', () => {
  const IDLE_MS = 60_000;
  const edit = (sql: string, at = path): void => {
    const db = new DatabaseSync(at);
    db.exec(sql);
    db.close();
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    copying.before = undefined;
    closeSharedCopies();
    vi.useRealTimers();
    vi.restoreAllMocks();
    expect(copies()).toEqual([]);
  });

  describe.each(Object.entries(states))('when %s', (_, arrange) => {
    beforeEach(arrange);

    it('serves every read, and leaves the folder as it was', () => {
      const before = filesIn(dir);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      const made = copies();
      expect(made).toHaveLength(1);
      for (let i = 0; i < 2; i++) expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      expect(copies()).toEqual(made);
      expect(filesIn(dir)).toEqual(before);
    });

    it('refuses to write, passes on what the reader throws, and can be read after that', () => {
      const before = filesIn(dir);
      const failure = new Error('the reader failed');
      expect(() => readSharedCopy(path, (db) => db.exec(insert('ours')))).toThrow();
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      expect(() => readSharedCopy(path, () => { throw failure; })).toThrow(failure);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      expect(filesIn(dir)).toEqual(before);
    });
  });

  it('is replaced when the running app commits a row to the log', async () => {
    const writer = await open();
    await writer.exec(`${TABLE}; ${insert('first')}`);
    expect(readSharedCopy(path, names)).toEqual(['first']);
    const [old] = copies();
    await writer.exec(insert('second'));
    const before = filesIn(dir);
    expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
    expect(copies()).toHaveLength(1);
    expect(copies()).not.toContain(old);
    expect(filesIn(dir)).toEqual(before);
  });

  it('is replaced when the database itself changes', () => {
    closed('DELETE');
    expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
    const [old] = copies();
    edit(insert('third'));
    expect(readSharedCopy(path, names)).toEqual(['first', 'second', 'third']);
    expect(copies()).toHaveLength(1);
    expect(copies()).not.toContain(old);
  });

  it.each(['-wal', '-journal'])('is replaced when a %s file appears or goes away', (suffix) => {
    closed(suffix === '-wal' ? 'WAL' : 'DELETE');
    const seen = new Set<string>();
    const read = (): void => {
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      expect(copies()).toHaveLength(1);
      seen.add(copies()[0]!);
    };
    read();
    writeFileSync(`${path}${suffix}`, '');
    read();
    rmSync(`${path}${suffix}`);
    read();
    expect(seen.size).toBe(3);
  });

  it('has a version that changes only with what would be read', async () => {
    const writer = await open();
    await writer.exec(`${TABLE}; ${insert('first')}`);
    const version = sharedCopyVersion(path);
    expect(copies()).toEqual([]);
    readSharedCopy(path, names);
    expect(sharedCopyVersion(path)).toBe(version);
    vi.advanceTimersByTime(IDLE_MS);
    expect(sharedCopyVersion(path)).toBe(version);
    await writer.exec(insert('second'));
    expect(sharedCopyVersion(path)).not.toBe(version);
  });

  it('is deleted a minute after the last read, and made again by the next one', () => {
    closed('WAL');
    readSharedCopy(path, names);
    const made = copies();
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(IDLE_MS - 1);
      expect(copies()).toEqual(made);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
    }
    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(copies()).toEqual(made);
    vi.advanceTimersByTime(1);
    expect(copies()).toEqual([]);
    expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
    expect(copies()).toHaveLength(1);
  });

  it('does not keep the process running, and is deleted when it exits', () => {
    closed('WAL');
    const source = pathToFileURL(join(import.meta.dirname, '../src/connectors/foreign-sqlite.ts')).href;
    const script = `
      import { readdirSync } from 'node:fs';
      import { readSharedCopy } from ${JSON.stringify(source)};
      const rows = readSharedCopy(${JSON.stringify(path)}, (db) => db.prepare('SELECT name FROM t').all().length);
      console.log(JSON.stringify([rows, readdirSync(${JSON.stringify(cacheDir)}).length]));
    `;
    const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: import.meta.dirname,
      encoding: 'utf8',
      // Less than the minute after which an unused copy is deleted anyway.
      timeout: 50_000,
      killSignal: 'SIGKILL',
    });
    expect(run.error, run.stderr).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([2, 1]);
    expect(copies()).toEqual([]);
  }, 55_000);

  it('belongs to one database', () => {
    closed('WAL');
    const other = join(dir, 'other.db');
    edit(`${TABLE}; ${insert('other')}`, other);
    readSharedCopy(path, names);
    const [first] = copies();
    expect(readSharedCopy(other, names)).toEqual(['other']);
    expect(copies()).toHaveLength(2);
    edit(insert('newer'), other);
    expect(readSharedCopy(other, names)).toEqual(['other', 'newer']);
    expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
    expect(copies()).toHaveLength(2);
    expect(copies()).toContain(first);
  });

  it('is left alone by a read that keeps no copy', () => {
    closed('WAL');
    readSharedCopy(path, names);
    const made = copies();
    expect(readForeignDatabase(path, names)).toEqual(['first', 'second']);
    expect(copies()).toEqual(made);
  });

  it('can still be read when it is hours old and another database is read', () => {
    closed('WAL');
    const other = join(dir, 'other.db');
    edit(`${TABLE}; ${insert('other')}`, other);
    readSharedCopy(path, names);
    const old = Date.now() / 1000 - 2 * 60 * 60;
    utimesSync(join(cacheDir, copies()[0]!), old, old);
    expect(readForeignDatabase(other, names)).toEqual(['other']);
    expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
  });

  it.each([
    ['missing', () => rmSync(path)],
    ['not a database', () => writeFileSync(path, garbage)],
    ['empty', () => writeFileSync(path, '')],
  ])('is not used once the file is %s, and the next good state is read', (_, damage) => {
    closed('DELETE');
    const good = readFileSync(path);
    expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
    damage();
    const before = filesIn(dir);
    for (let i = 0; i < 2; i++) expect(() => readSharedCopy(path, names)).toThrow();
    expect(filesIn(dir)).toEqual(before);
    writeFileSync(path, good);
    expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
  });

  it('has no version when the database is missing', () => {
    expect(() => sharedCopyVersion(path)).toThrow();
    closed('WAL');
    readSharedCopy(path, names);
    rmSync(path);
    expect(() => sharedCopyVersion(path)).toThrow();
  });

  it('is closed with those of every other database, and made again by the next read', () => {
    closed('WAL');
    const other = join(dir, 'other.db');
    edit(`${TABLE}; ${insert('other')}`, other);
    for (const close of [closeSharedCopies, closeDatabaseCopies]) {
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      expect(readSharedCopy(other, names)).toEqual(['other']);
      expect(copies()).toHaveLength(2);
      close();
      expect(copies()).toEqual([]);
    }
  });

  it('is dropped when the reader throws', () => {
    closed('WAL');
    expect(() => readSharedCopy(path, () => { throw new Error('the reader failed'); })).toThrow('the reader failed');
    expect(copies()).toEqual([]);
  });

  describe('while the database changes', () => {
    const readState = (): { rows: unknown[]; version: string } =>
      readSharedCopy(path, (db, version) => ({ rows: names(db), version }));
    let busy: number;
    beforeEach(() => {
      busy = 0;
    });
    const keepsChanging = (): void => {
      copying.before = (from) => {
        if (from === realpathSync(path)) edit(insert(`busy ${++busy}`));
      };
    };

    it('tells the reader the version that it has', () => {
      closed('DELETE');
      const first = sharedCopyVersion(path);
      expect(readState()).toEqual({ rows: ['first', 'second'], version: first });
      expect(readState().version).toBe(first);
      edit(insert('third'));
      const second = sharedCopyVersion(path);
      expect(second).not.toBe(first);
      expect(readState()).toEqual({ rows: ['first', 'second', 'third'], version: second });
    });

    it('stays in use, as the version that it is, until a copy succeeds', () => {
      closed('DELETE');
      const earlier = readState();
      edit(insert('third'));
      keepsChanging();
      for (let i = 0; i < 2; i++) expect(readState()).toEqual(earlier);
      expect(copies()).toHaveLength(1);
      expect(sharedCopyVersion(path)).not.toBe(earlier.version);
      copying.before = undefined;
      const { rows, version } = readState();
      expect(rows.slice(0, 4)).toEqual(['first', 'second', 'third', 'busy 1']);
      expect(rows).toHaveLength(3 + busy);
      expect(version).toBe(sharedCopyVersion(path));
      expect(copies()).toHaveLength(1);
    });

    it('fails when there is no earlier one, and is made once the database is quiet', () => {
      closed('DELETE');
      keepsChanging();
      expect(() => readState()).toThrow();
      expect(copies()).toEqual([]);
      copying.before = undefined;
      expect(readState().rows.slice(0, 2)).toEqual(['first', 'second']);
    });
  });

  describe('that takes long to make', () => {
    const COPYING_MS = 10_000;
    const PAUSE_MS = 20 * COPYING_MS;
    const MB = 1 << 20;
    let now: number;
    let attempts: number;
    let whileCopying: () => void;

    beforeEach(() => {
      now = 1;
      attempts = 0;
      whileCopying = () => {};
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      copying.before = (from) => {
        if (from !== realpathSync(path)) return;
        attempts += 1;
        now += COPYING_MS;
        whileCopying();
      };
    });
    const pass = (ms: number): void => {
      now += ms;
      vi.advanceTimersByTime(ms);
    };
    const fill = (bytes: number): void => {
      closed('WAL');
      edit(`CREATE TABLE filler AS SELECT zeroblob(${bytes}) AS b`);
    };
    /** No file system lets the log be copied now. */
    const breakLog = (): void => void mkdirSync(`${path}-wal`);
    const repairLog = (): void => rmSync(`${path}-wal`, { recursive: true });
    const failureOf = (read: () => unknown): unknown => {
      try {
        read();
      } catch (err) {
        return err;
      }
      throw new Error('it did not fail');
    };

    it('is used for 20 times as long when the database is above 16 MB, also when that changes', () => {
      fill(16 * MB);
      expect(statSync(path).size).toBeGreaterThan(16 * MB);
      const version = sharedCopyVersion(path);
      const readState = (): unknown[] => readSharedCopy(path, (db, read) => [names(db), read]);
      expect(readState()).toEqual([['first', 'second'], version]);
      const made = copies();
      edit(insert('third'));
      const before = filesIn(dir);
      pass(PAUSE_MS - 1);
      expect(sharedCopyVersion(path)).toBe(version);
      expect(readState()).toEqual([['first', 'second'], version]);
      expect(copies()).toEqual(made);
      pass(1);
      expect(sharedCopyVersion(path)).not.toBe(version);
      expect(readState()).toEqual([['first', 'second', 'third'], sharedCopyVersion(path)]);
      expect(copies()).toHaveLength(1);
      expect(copies()).not.toEqual(made);
      expect(attempts).toBe(2);
      expect(filesIn(dir)).toEqual(before);
    });

    it('is kept after that time while a database above 16 MB is unchanged', () => {
      fill(16 * MB);
      readSharedCopy(path, names);
      const made = copies();
      pass(PAUSE_MS + 1);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      expect(copies()).toEqual(made);
    });

    it('is deleted a minute after that time when nothing reads it', () => {
      fill(16 * MB);
      readSharedCopy(path, names);
      const made = copies();
      pass(PAUSE_MS + IDLE_MS - 1);
      expect(copies()).toEqual(made);
      pass(1);
      expect(copies()).toEqual([]);
    });

    it('is replaced at once when a database below 16 MB changes, and deleted after a minute', () => {
      fill(15 * MB);
      expect(statSync(path).size).toBeLessThan(16 * MB);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      edit(insert('third'));
      expect(readSharedCopy(path, names)).toEqual(['first', 'second', 'third']);
      pass(IDLE_MS);
      expect(copies()).toEqual([]);
    });

    it.each(['-wal', '-journal'])('is used for longer when only the %s file makes it large', (suffix) => {
      closed(suffix === '-wal' ? 'WAL' : 'DELETE');
      writeFileSync(`${path}${suffix}`, '');
      truncateSync(`${path}${suffix}`, 16 * MB);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      rmSync(`${path}${suffix}`);
      edit(insert('third'));
      pass(PAUSE_MS - 1);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      pass(1);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second', 'third']);
    });

    it.each([
      ['has no earlier copy', false],
      ['has an earlier copy', true],
    ])('is not tried again during the pause when it failed for a large database that %s', (_, earlier) => {
      fill(16 * MB);
      if (earlier) {
        readSharedCopy(path, names);
        pass(PAUSE_MS);
        expect(copies()).toHaveLength(1);
        attempts = 0;
      }
      breakLog();
      const failure = failureOf(() => readSharedCopy(path, names));
      expect(failure).toBeInstanceOf(Error);
      expect(copies()).toEqual([]);
      repairLog();
      pass(PAUSE_MS - 1);
      expect(failureOf(() => readSharedCopy(path, names))).toBe(failure);
      expect(attempts).toBe(1);
      pass(1);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      expect(attempts).toBe(2);
    });

    it.each([
      ['has no earlier copy', false],
      ['has an earlier copy', true],
    ])('is tried again by the next read when it failed for a small database that %s', (_, earlier) => {
      closed('WAL');
      if (earlier) readSharedCopy(path, names);
      attempts = 0;
      breakLog();
      for (let i = 0; i < 2; i++) expect(() => readSharedCopy(path, names)).toThrow();
      expect(attempts).toBe(2);
      expect(copies()).toEqual([]);
      repairLog();
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
    });

    it('leaves the earlier one in use for the pause when a large database changed all the while', () => {
      fill(16 * MB);
      const version = sharedCopyVersion(path);
      const readState = (): unknown[] => readSharedCopy(path, (db, read) => [names(db), read]);
      readState();
      pass(PAUSE_MS);
      edit(insert('third'));
      whileCopying = () => edit(insert('busy'));
      const start = now;
      expect(readState()).toEqual([['first', 'second'], version]);
      const pause = 20 * (now - start);
      expect(pause).toBeGreaterThanOrEqual(PAUSE_MS);
      whileCopying = () => {};
      attempts = 0;
      pass(pause - 1);
      expect(readState()).toEqual([['first', 'second'], version]);
      expect(attempts).toBe(0);
      expect(copies()).toHaveLength(1);
      pass(1);
      expect((readState()[0] as string[]).slice(0, 4)).toEqual(['first', 'second', 'third', 'busy']);
      expect(attempts).toBe(1);
      expect(copies()).toHaveLength(1);
    });

    it('is kept during the pause when the reader throws, and dropped after it', () => {
      fill(16 * MB);
      const failure = new Error('the reader failed');
      const fail = (): unknown => readSharedCopy(path, () => { throw failure; });
      expect(fail).toThrow(failure);
      const made = copies();
      expect(made).toHaveLength(1);
      expect(fail).toThrow(failure);
      expect(readSharedCopy(path, names)).toEqual(['first', 'second']);
      expect(copies()).toEqual(made);
      expect(attempts).toBe(1);
      pass(PAUSE_MS);
      expect(fail).toThrow(failure);
      expect(copies()).toEqual([]);
    });
  });
});
