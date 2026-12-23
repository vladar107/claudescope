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
  it('fails only its own load and leaves the index usable', async (ctx) => {
    const preEpoch = writeSession('pre-epoch');
    const epoch = writeSession('epoch');

    const duck = await import('../src/db/duckdb.js');
    closeConnection = duck.closeConnection;
    const { reindex } = await import('../src/data/indexing/index.js');
    await reindex();

    appendFileSync(preEpoch, jsonl([turn('pre-epoch', 2)]));
    appendFileSync(epoch, jsonl([turn('epoch', 2)]));
    const past = new Date(-86_400_000);
    try {
      utimesSync(preEpoch, past, past);
    } catch {
      ctx.skip();
    }
    if (process.platform !== 'win32' && statSync(preEpoch).mtimeMs >= 0) ctx.skip();
    utimesSync(epoch, new Date(0), new Date(0));
    writeSession('after');

    await reindex();

    const conn = await duck.getConnection();
    const counts = await duck.queryRows(
      conn,
      'SELECT session_id, count(*) AS n FROM events GROUP BY session_id ORDER BY session_id',
    );
    expect(counts).toEqual([
      { session_id: 'after', n: 1 },
      { session_id: 'epoch', n: 2 },
      { session_id: 'pre-epoch', n: process.platform === 'win32' ? 1 : 2 },
    ]);
  });
});
