import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

const work = mkdtempSync(join(tmpdir(), 'claudescope-searchfork-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const NEEDLE = 'xyzzyplugh';

function writeFixtures(): void {
  const proj = join(projectsDir, 'enc-projS');
  mkdirSync(proj, { recursive: true });

  const lines = (sessionId: string, forked: boolean): string =>
    [
      {
        sessionId,
        cwd: '/tmp/projS',
        type: 'user',
        uuid: 'shared-u1',
        parentUuid: null,
        timestamp: '2026-04-01T10:00:00.000Z',
        isSidechain: false,
        message: { role: 'user', content: `please find ${NEEDLE} in here` },
        ...(forked ? { forkedFrom: { sessionId: 'sessOrig', messageUuid: 'shared-u1' } } : {}),
      },
      {
        sessionId,
        cwd: '/tmp/projS',
        type: 'assistant',
        uuid: 'shared-a1',
        parentUuid: 'shared-u1',
        timestamp: '2026-04-01T10:00:01.000Z',
        isSidechain: false,
        message: {
          role: 'assistant',
          id: 'msg_shared',
          model: 'claude-opus-4-8',
          content: [{ type: 'text', text: `found ${NEEDLE} for you` }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
        ...(forked ? { forkedFrom: { sessionId: 'sessOrig', messageUuid: 'shared-a1' } } : {}),
      },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n';

  writeFileSync(join(proj, 'sessOrig.jsonl'), lines('sessOrig', false));
  writeFileSync(join(proj, 'sessFork.jsonl'), lines('sessFork', true));
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;
let queryRows: typeof import('../src/db/duckdb.js').queryRows;

beforeAll(async () => {
  writeFixtures();
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  const duck = await import('../src/db/duckdb.js');
  ({ closeConnection, queryRows } = duck);
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('a duplicated events.uuid', () => {
  it('really is present — the precondition for the multi-row lookup', async () => {
    const conn = await (await import('../src/db/duckdb.js')).getConnection();
    const rows = await queryRows(
      conn,
      "SELECT uuid, count(*) AS n FROM events WHERE uuid = 'shared-a1' GROUP BY uuid",
    );
    expect(Number(rows[0]?.n)).toBe(2);
  });

  it('still yields a doc_id of path and uuid that is unique per row — the FTS key', async () => {
    const conn = await (await import('../src/db/duckdb.js')).getConnection();
    const rows = await queryRows(
      conn,
      `SELECT count(*) AS n, count(DISTINCT doc_id) AS distinct_ids,
              count(*) FILTER (WHERE doc_id IS DISTINCT FROM hash(file_path, uuid)) AS wrong
       FROM events`,
    );
    expect(Number(rows[0]?.n)).toBeGreaterThan(0);
    expect(Number(rows[0]?.distinct_ids)).toBe(Number(rows[0]?.n));
    expect(Number(rows[0]?.wrong)).toBe(0);
  });
});

describe('the shared connection', () => {
  it('keeps scalar subqueries strict — no connection-wide relaxation', async () => {
    const conn = await (await import('../src/db/duckdb.js')).getConnection();
    const rows = await queryRows(
      conn,
      "SELECT current_setting('scalar_subquery_error_on_multiple_rows') AS strict",
    );
    expect(rows[0]?.strict).toBe(true);
  });
});

describe('GET /api/search over forked sessions', () => {
  it('returns hits instead of failing on the multi-row subquery', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/search?q=${NEEDLE}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.sessions.length).toBeGreaterThan(0);
    expect(body.sessions[0].snippet).toContain('<mark>');
    const hitSessions = new Set(body.sessions.map((s: { sessionId: string }) => s.sessionId));
    expect(hitSessions).toEqual(new Set(['sessOrig', 'sessFork']));
  });

  it.each(['', '&literal=true'])('counts for each session only its own copy of a message (%j)', async (mode) => {
    const { sessions } = (await app.inject({ method: 'GET', url: `/api/search?q=${NEEDLE}${mode}` })).json();
    expect(sessions).toHaveLength(2);
    for (const s of sessions) {
      expect(s.matchCount).toBe(2);
      expect([s.messageUuid, ...s.moreMatches.map((m: { messageUuid: string }) => m.messageUuid)].sort()).toEqual(['shared-a1', 'shared-u1']);
    }
  });

  it('works on a connection that has served no prior search', async () => {
    const Fastify = (await import('fastify')).default;
    const { registerRoutes } = await import('../src/routes/index.js');
    const fresh = Fastify();
    await registerRoutes(fresh);
    await fresh.ready();
    const res = await fresh.inject({ method: 'GET', url: `/api/search?q=${NEEDLE}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().sessions.length).toBeGreaterThan(0);
    await fresh.close();
  });
});
