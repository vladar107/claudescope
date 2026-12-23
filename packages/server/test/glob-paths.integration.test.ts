import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-globpaths-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.PRICING_REFRESH_INTERVAL_MS = '0';

function writeFixtures(): void {
  const bracketDir = join(projectsDir, '-Users-me-proj-[1]');
  const plainDir = join(projectsDir, '-Users-me-proj-1');
  mkdirSync(bracketDir, { recursive: true });
  mkdirSync(plainDir, { recursive: true });

  const baseA = { sessionId: 'sessA', cwd: '/tmp/proj1a', gitBranch: 'main', version: '2.1.0' };
  writeFileSync(
    join(bracketDir, 'sess.jsonl'),
    jsonl([
      { type: 'ai-title', sessionId: 'sessA', aiTitle: 'Session A' },
      { ...baseA, type: 'user', uuid: 'a-u1', parentUuid: null, timestamp: '2026-05-01T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'needle-A unique text' } },
      { ...baseA, type: 'assistant', uuid: 'a-a1', parentUuid: 'a-u1', timestamp: '2026-05-01T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'reply-A unique text' }], usage: { input_tokens: 10, output_tokens: 5 } } },
    ]),
  );

  const baseB = { sessionId: 'sessB', cwd: '/tmp/proj1b', gitBranch: 'main', version: '2.1.0' };
  writeFileSync(
    join(plainDir, 'sess.jsonl'),
    jsonl([
      { type: 'ai-title', sessionId: 'sessB', aiTitle: 'Session B' },
      { ...baseB, type: 'user', uuid: 'b-u1', parentUuid: null, timestamp: '2026-05-02T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'needle-B unique text' } },
      { ...baseB, type: 'assistant', uuid: 'b-a1', parentUuid: 'b-u1', timestamp: '2026-05-02T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'reply-B unique text' }], usage: { input_tokens: 12, output_tokens: 6 } } },
    ]),
  );
}

let getConnection: typeof import('../src/db/duckdb.js').getConnection;
let queryRows: typeof import('../src/db/duckdb.js').queryRows;
let closeConnection: typeof import('../src/db/duckdb.js').closeConnection;

afterAll(async () => {
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('a bracketed project directory name', () => {
  it('does not leak into a sibling directory that matches it as a glob', async () => {
    writeFixtures();

    const duck = await import('../src/db/duckdb.js');
    ({ getConnection, queryRows, closeConnection } = duck);
    const { reindex } = await import('../src/data/indexing/index.js');
    await reindex();

    const conn = await getConnection();
    const counts = await queryRows(
      conn,
      "SELECT session_id, count(*) AS n FROM events GROUP BY session_id ORDER BY session_id",
    );
    expect(counts).toEqual([
      { session_id: 'sessA', n: 2 },
      { session_id: 'sessB', n: 2 },
    ]);

    const textA = await queryRows(
      conn,
      "SELECT text_content FROM events WHERE session_id = 'sessA' AND role = 'user'",
    );
    expect(textA[0]?.text_content).toBe('needle-A unique text');

    const textB = await queryRows(
      conn,
      "SELECT text_content FROM events WHERE session_id = 'sessB' AND role = 'user'",
    );
    expect(textB[0]?.text_content).toBe('needle-B unique text');
  });
});
