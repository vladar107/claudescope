import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import type { FastifyInstance } from 'fastify';
import type { ReindexResponse } from '@claudescope/shared';

const work = mkdtempSync(join(tmpdir(), 'claudescope-fts-debounce-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.FTS_REBUILD_MIN_INTERVAL_MS = '3600000';

const projDir = join(projectsDir, 'enc-projFts');

const WORDS = { a: 'quokkazero', b: 'quokkaone', c: 'quokkatwo', d: 'quokkathree' } as const;

const writeSession = (session: string, word: string): void => {
  const base = { sessionId: session, cwd: '/tmp/projFts', isSidechain: false };
  const lines = [
    {
      ...base,
      type: 'user',
      uuid: `${session}-u1`,
      parentUuid: null,
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: `please handle ${word} now` },
    },
    {
      ...base,
      type: 'assistant',
      uuid: `${session}-a1`,
      parentUuid: `${session}-u1`,
      timestamp: '2026-01-01T10:00:01.000Z',
      message: {
        role: 'assistant',
        id: `msg-${session}-a1`,
        model: 'some-unlisted-model',
        content: [{ type: 'text', text: `done with ${word}` }],
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    },
  ];
  writeFileSync(join(projDir, `${session}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
};

let reindex: (opts?: { flushFts?: boolean }) => Promise<ReindexResponse>;
let conn: DuckDBConnection;
let queryRows: typeof import('../src/db/duckdb.js').queryRows;
let sqlString: typeof import('../src/db/duckdb.js').sqlString;
let closeConnection: () => Promise<void>;

async function loadServerModules(): Promise<void> {
  ({ reindex } = await import('../src/data/indexing/index.js'));
  const duck = await import('../src/db/duckdb.js');
  ({ queryRows, sqlString, closeConnection } = duck);
  conn = await duck.getConnection();
}

const ftsFinds = async (term: string, sessionId: string): Promise<boolean> => {
  const rows = await queryRows(
    conn,
    `SELECT session_id FROM (
       SELECT session_id, fts_main_events.match_bm25(doc_id, ${sqlString(term)}) AS score
       FROM events WHERE text_content IS NOT NULL
     ) WHERE score IS NOT NULL AND session_id = ${sqlString(sessionId)}`,
  );
  return rows.length > 0;
};

const ftsStaleFlag = async (): Promise<string | null> => {
  const rows = await queryRows(conn, "SELECT value FROM meta WHERE key = 'fts_stale'");
  return rows.length > 0 ? String(rows[0]?.value) : null;
};

const sessionIndexed = async (id: string): Promise<boolean> => {
  const rows = await queryRows(conn, `SELECT id FROM sessions WHERE id = ${sqlString(id)}`);
  return rows.length > 0;
};

beforeAll(async () => {
  mkdirSync(projDir, { recursive: true });
  mkdirSync(join(work, 'home'), { recursive: true });
  await loadServerModules();
});

afterAll(async () => {
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('the FTS rebuild debounce', () => {
  it('rebuilds on the first pass of a process', async () => {
    writeSession('ftsA', WORDS.a);
    const pass = await reindex();
    expect(pass.reindexed).toBe(1);
    expect(await ftsFinds(WORDS.a, 'ftsA')).toBe(true);
    expect(await ftsStaleFlag()).toBeNull();
  });

  it('skips the rebuild inside the window but keeps the derived tables fresh', async () => {
    writeSession('ftsB', WORDS.b);
    const pass = await reindex();
    expect(pass.reindexed).toBe(1);

    expect(await sessionIndexed('ftsB')).toBe(true);
    expect(await ftsFinds(WORDS.b, 'ftsB')).toBe(false);
    expect(await ftsStaleFlag()).toBe('1');
  });

  it('pays the debt on the next idle pass and clears the flag', async () => {
    const pass = await reindex();
    expect(pass.reindexed).toBe(0);
    expect(pass.failed).toBe(0);
    expect(await ftsFinds(WORDS.b, 'ftsB')).toBe(true);
    expect(await ftsStaleFlag()).toBeNull();
  });

  it('pays a debt recorded before a restart, on the first pass after it', async () => {
    writeSession('ftsC', WORDS.c);
    await reindex();
    expect(await ftsFinds(WORDS.c, 'ftsC')).toBe(false);
    expect(await ftsStaleFlag()).toBe('1');

    await closeConnection();
    vi.resetModules();
    await loadServerModules();

    const pass = await reindex();
    expect(pass.reindexed).toBe(0);
    expect(await ftsFinds(WORDS.c, 'ftsC')).toBe(true);
    expect(await ftsStaleFlag()).toBeNull();
  });

  it('flushes on request, without waiting for the window', async () => {
    writeSession('ftsD', WORDS.d);
    await reindex();
    expect(await ftsFinds(WORDS.d, 'ftsD')).toBe(false);

    await reindex({ flushFts: true });
    expect(await ftsFinds(WORDS.d, 'ftsD')).toBe(true);
    expect(await ftsStaleFlag()).toBeNull();
  });

  it('flushes for POST /api/reindex — a user-initiated pass expects fresh search', async () => {
    const session = 'ftsE';
    const word = 'quokkafour';
    writeSession(session, word);
    await reindex();
    expect(await ftsFinds(word, session)).toBe(false);

    const Fastify = (await import('fastify')).default;
    const { registerRoutes } = await import('../src/routes/index.js');
    const app: FastifyInstance = Fastify();
    await registerRoutes(app);
    await app.ready();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/reindex' });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }

    expect(await ftsFinds(word, session)).toBe(true);
    expect(await ftsStaleFlag()).toBeNull();
  });
});
