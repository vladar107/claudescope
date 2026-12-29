import { afterAll, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPreEpochMtime } from '../src/util/mtime.js';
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
  it('is loaded like any other, whether it is new, rewritten or longer', async (ctx) => {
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
      } catch {}
      if (isPreEpochMtime(statSync(path).mtimeMs)) continue;
      // DuckDB 1.5 failed on Windows only, so a skip there would hide the case that matters.
      expect(process.platform).not.toBe('win32');
      ctx.skip();
    }
    utimesSync(epoch, new Date(0), new Date(0));
    writeSession('later');

    expect(await reindex()).toMatchObject({ reindexed: 5, failed: 0 });

    const conn = await duck.getConnection();
    const indexed = async () =>
      (await duck.queryRows(conn, 'SELECT uuid FROM events ORDER BY uuid')).map((r) => r.uuid);
    const all = [
      'appended-u1',
      'appended-u2',
      'created-u1',
      'epoch-u1',
      'epoch-u2',
      'later-u1',
      'rewritten-u3',
      'rewritten-u4',
    ];
    expect(await indexed()).toEqual(all);

    // The date must not make the next pass read the files again.
    writeSession('last');
    expect(await reindex()).toMatchObject({ reindexed: 1, failed: 0 });
    expect(await indexed()).toEqual([...all, 'last-u1'].sort());
  });
});
