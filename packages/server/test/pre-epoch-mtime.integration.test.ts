import { afterAll, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-pre-epoch-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.PRICING_REFRESH_INTERVAL_MS = '0';

const turn = (sessionId: string, n: number): Record<string, unknown> => ({
  sessionId,
  cwd: `/tmp/${sessionId}`,
  gitBranch: 'main',
  version: '2.1.0',
  type: 'user',
  uuid: `${sessionId}-u${n}`,
  parentUuid: n === 1 ? null : `${sessionId}-u${n - 1}`,
  timestamp: `2026-05-01T10:00:0${n}.000Z`,
  isSidechain: false,
  message: { role: 'user', content: `${sessionId} turn ${n}` },
});

function writeSession(sessionId: string): string {
  const dir = join(projectsDir, `-tmp-${sessionId}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.jsonl`);
  writeFileSync(path, jsonl([turn(sessionId, 1)]));
  return path;
}

let closeConnection: typeof import('../src/db/duckdb.js').closeConnection | undefined;

afterAll(async () => {
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('a transcript dated before 1970', () => {
  // DuckDB on Windows cannot read such a file. The lines added to one reach it through a file of our own.
  it('fails only its own full load, keeps its indexed rows, and leaves the index usable', async (ctx) => {
    const appended = writeSession('appended');
    const rewritten = writeSession('rewritten');
    const epoch = writeSession('epoch');

    const duck = await import('../src/db/duckdb.js');
    closeConnection = duck.closeConnection;
    const { reindex } = await import('../src/data/indexing/index.js');
    await reindex();

    appendFileSync(appended, jsonl([turn('appended', 2)]));
    writeFileSync(rewritten, jsonl([turn('rewritten', 3), turn('rewritten', 4)]));
    const created = writeSession('created');
    appendFileSync(epoch, jsonl([turn('epoch', 2)]));
    const past = new Date(-86_400_000);
    for (const path of [appended, rewritten, created]) {
      try {
        utimesSync(path, past, past);
      } catch {
        ctx.skip();
      }
      if (process.platform !== 'win32' && statSync(path).mtimeMs >= 0) ctx.skip();
    }
    utimesSync(epoch, new Date(0), new Date(0));
    writeSession('later');

    const { failed } = await reindex();

    const conn = await duck.getConnection();
    const indexed = (await duck.queryRows(conn, 'SELECT uuid FROM events ORDER BY uuid')).map((r) => r.uuid);
    const unreadable = process.platform === 'win32';
    expect(failed).toBe(unreadable ? 2 : 0);
    expect(indexed).toEqual([
      'appended-u1',
      'appended-u2',
      ...(unreadable ? [] : ['created-u1']),
      'epoch-u1',
      'epoch-u2',
      'later-u1',
      ...(unreadable ? ['rewritten-u1'] : ['rewritten-u3', 'rewritten-u4']),
    ]);
  });
});
