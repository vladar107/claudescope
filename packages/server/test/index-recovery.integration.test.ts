import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { type ChildProcess, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-recovery-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.PRICING_REFRESH_INTERVAL_MS = '0';

function writeFixture(): void {
  const proj = join(projectsDir, 'enc-projR');
  mkdirSync(proj, { recursive: true });
  const base = { sessionId: 'sessR', cwd: '/tmp/projR', gitBranch: 'main', version: '2.1.0' };
  writeFileSync(
    join(proj, 'sessR.jsonl'),
    jsonl([
      { type: 'ai-title', sessionId: 'sessR', aiTitle: 'Session R' },
      { ...base, type: 'user', uuid: 'r-u1', parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'hello recovery' } },
      { ...base, type: 'assistant', uuid: 'r-a1', parentUuid: 'r-u1', timestamp: '2026-01-01T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'recovered' }], usage: { input_tokens: 100, output_tokens: 50 } } },
    ]),
  );
}

writeFixture();

async function loadDbModules(dbPath: string) {
  process.env.DUCKDB_PATH = dbPath;
  vi.resetModules();
  const { getConnection, closeConnection, queryRows } = await import('../src/db/duckdb.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  return { getConnection, closeConnection, queryRows, reindex };
}

type DbModules = Awaited<ReturnType<typeof loadDbModules>>;

async function snapshot(db: DbModules): Promise<{ ids: unknown[]; events: number }> {
  const conn = await db.getConnection();
  const ids = (await db.queryRows(conn, 'SELECT id FROM sessions ORDER BY id')).map((r) => r.id);
  const rows = await db.queryRows(conn, 'SELECT count(*) AS n FROM events');
  return { ids, events: Number(rows[0]?.n ?? 0) };
}

const RECOVERY_LOG = 'discarding and rebuilding';

const LOCK_HOLDER = fileURLToPath(new URL('./duckdb-lock-holder.mjs', import.meta.url));

async function holdLock(dbPath: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [LOCK_HOLDER, dbPath], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('lock holder never reported ready')), 20_000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (chunk.includes('locked')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`lock holder exited early (${code})`));
    });
  });
  return child;
}

async function releaseLock(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.stdin?.end();
  child.kill();
  await exited;
}

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('byte-corrupted index file', () => {
  it('is discarded and rebuilt to the same sessions on the next open', async () => {
    const dbPath = join(work, 'corrupt.duckdb');

    let db = await loadDbModules(dbPath);
    await db.reindex();
    const before = await snapshot(db);
    expect(before.ids).toEqual(['sessR']);
    expect(before.events).toBeGreaterThan(0);
    await db.closeConnection();

    writeFileSync(dbPath, randomBytes(8192));
    rmSync(`${dbPath}.wal`, { force: true });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    db = await loadDbModules(dbPath);
    await expect(db.getConnection()).resolves.toBeTruthy();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(RECOVERY_LOG), expect.anything());
    warn.mockRestore();

    await db.reindex();
    expect(await snapshot(db)).toEqual(before);
    await db.closeConnection();
  });
});

describe('stale schema signature', () => {
  it('keeps the index and its sessions, and stamps the current signature', async () => {
    const dbPath = join(work, 'stale.duckdb');

    let db = await loadDbModules(dbPath);
    await db.reindex();
    const before = await snapshot(db);
    expect(before.ids).toEqual(['sessR']);

    const conn = await db.getConnection();
    await conn.run(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_signature', 'STALE-DOES-NOT-MATCH')",
    );
    await conn.run('CHECKPOINT');
    await db.closeConnection();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    db = await loadDbModules(dbPath);
    expect(await snapshot(db)).toEqual(before);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining(RECOVERY_LOG), expect.anything());
    warn.mockRestore();

    await db.reindex();
    expect(await snapshot(db)).toEqual(before);

    const conn2 = await db.getConnection();
    const rows = await db.queryRows(conn2, "SELECT value FROM meta WHERE key = 'schema_signature'");
    expect(rows[0]?.value).not.toBe('STALE-DOES-NOT-MATCH');
    expect(String(rows[0]?.value)).toMatch(/^[0-9a-f]{40}$/);
    await db.closeConnection();
  });
});

describe('closing and reopening in one process', () => {
  it('loads files again after a close, and after a rebuild of the closed index', async () => {
    const db = await loadDbModules(join(work, 'reopen.duckdb'));
    const { discardDbFiles } = await import('../src/db/duckdb.js');
    await db.reindex();
    const before = await snapshot(db);
    expect(before.ids).toEqual(['sessR']);

    for (const reset of [() => {}, discardDbFiles]) {
      await db.closeConnection();
      reset();
      const conn = await db.getConnection();
      await conn.run('DELETE FROM events');
      await conn.run('DELETE FROM files');
      const pass = await db.reindex();
      expect(pass).toMatchObject({ reindexed: 1, failed: 0 });
      expect(await snapshot(db)).toEqual(before);
    }
    await db.closeConnection();
  });
});

describe.skipIf(process.platform === 'win32')('index locked by another process', () => {
  it('reports the conflict and leaves the database on disk', async () => {
    const dbPath = join(work, 'locked.duckdb');

    let db = await loadDbModules(dbPath);
    await db.reindex();
    const before = await snapshot(db);
    expect(before.ids).toEqual(['sessR']);
    const conn = await db.getConnection();
    await conn.run('CHECKPOINT');
    await db.closeConnection();
    const sizeBefore = statSync(dbPath).size;

    const holder = await holdLock(dbPath);
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      db = await loadDbModules(dbPath);
      await expect(db.getConnection()).rejects.toThrow(/lock/i);
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining(RECOVERY_LOG),
        expect.anything(),
      );
      warn.mockRestore();

      expect(existsSync(dbPath)).toBe(true);
      expect(statSync(dbPath).size).toBe(sizeBefore);
    } finally {
      await releaseLock(holder);
    }

    expect(await snapshot(db)).toEqual(before);
    await db.closeConnection();
  });
});

describe('DuckDB extension directory', () => {
  it('is redirected to the configured dir, not DuckDB’s default', async () => {
    const dbPath = join(work, 'extdir.duckdb');
    const db = await loadDbModules(dbPath);
    const { DUCKDB_EXTENSION_DIR } = await import('../src/config.js');

    const conn = await db.getConnection();
    const rows = await db.queryRows(conn, "SELECT current_setting('extension_directory') AS dir");
    expect(rows[0]?.dir).toBe(DUCKDB_EXTENSION_DIR);
    await db.closeConnection();
  });
});
