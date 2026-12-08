/**
 * DuckDB on Windows fails to stat a file whose mtime is before 1970
 * (`FromTimeT failed: null pointer returned`), and that InternalException
 * invalidates the database: every later query on the shared connection fails
 * until a restart. macOS and Linux read the same file fine. `sqlPath`
 * (db/duckdb.ts) refuses such a file on Windows before DuckDB sees it, so the
 * load fails like any unreadable transcript and the index keeps working.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// --- temp locations (decided before any server module is imported) ----------
const work = mkdtempSync(join(tmpdir(), 'claudescope-pre-epoch-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
for (const v of [
  'CODEX_SESSIONS_DIR',
  'JUNIE_SESSIONS_DIR',
  'PI_SESSIONS_DIR',
  'OPENCODE_DATA_DIR',
  'COPILOT_SESSIONS_DIR',
  'ANTIGRAVITY_CLI_DIR',
  'ANTIGRAVITY_DIR',
  'GROK_SESSIONS_DIR',
  'FREEHAND_SESSIONS_DIR',
]) {
  process.env[v] = join(work, `${v.toLowerCase()}-empty`);
}
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.REINDEX_INTERVAL_MS = '0';
process.env.PRICING_REFRESH_INTERVAL_MS = '0';

const jsonl = (events: unknown[]): string => events.map((e) => JSON.stringify(e)).join('\n') + '\n';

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
    const { reindex } = await import('../src/data/index.js');
    await reindex();

    appendFileSync(preEpoch, jsonl([turn('pre-epoch', 2)]));
    appendFileSync(epoch, jsonl([turn('epoch', 2)]));
    const past = new Date(-86_400_000);
    try {
      utimesSync(preEpoch, past, past);
    } catch {
      ctx.skip();
    }
    // Node on Windows reports a pre-1970 mtime wrapped past 2038, never negative.
    if (process.platform !== 'win32' && statSync(preEpoch).mtimeMs >= 0) ctx.skip();
    // Mirrored transcripts land at mtime 0: the upload clamps pre-1970 to it.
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
      // Windows skips the backdated file and keeps what was indexed before.
      { session_id: 'pre-epoch', n: process.platform === 'win32' ? 1 : 2 },
    ]);
  });
});
