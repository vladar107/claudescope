import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InsightFinding, InsightsResponse } from '@claudescope/shared';
import { session as copilotSession } from './connector-fixtures/copilot.js';
import { jsonl } from './helpers.js';

const WINDOW = 200_000;
const MODEL = 'claude-sonnet-4-5';
const CWD = '/tmp/contextproj';

interface Prompts {
  first: number;
  last: number;
  compactions?: number;
}

function writeSession(id: string, day: string, { first, last, compactions = 0 }: Prompts): void {
  const row = (type: string, uuid: string, sec: number, message: object, extra: object = {}) => ({
    type, uuid: `${id}-${uuid}`, parentUuid: null, sessionId: id, timestamp: `${day}T10:00:${String(sec).padStart(2, '0')}.000Z`,
    cwd: CWD, isSidechain: false, message: { role: type, ...message }, ...extra,
  });
  const reply = (uuid: string, sec: number, prompt: number, extra: object = {}) =>
    row('assistant', uuid, sec, {
      id: `msg-${id}-${uuid}`,
      model: MODEL,
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 500, output_tokens: 5, cache_read_input_tokens: prompt - 800, cache_creation_input_tokens: 300 },
    }, extra);
  const dir = join(process.env.CLAUDE_PROJECTS_DIR!, '-tmp-contextproj');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), jsonl([
    row('user', 'u', 0, { content: 'go' }),
    reply('side', 1, WINDOW, { isSidechain: true }),
    reply('first', 2, first),
    ...Array.from({ length: compactions }, (_, n) =>
      row('user', `c${n}`, 10 + n, { content: 'Summary of the work so far.' }, { isCompactSummary: true })),
    reply('last', 30, last),
  ]));
}

let app: FastifyInstance;

beforeAll(async () => {
  const rate = { input: 1, output: 1, cacheWrite: 1, cacheRead: 1, contextWindow: WINDOW };
  mkdirSync(process.env.CLAUDESCOPE_HOME!, { recursive: true });
  writeFileSync(join(process.env.CLAUDESCOPE_HOME!, 'pricing.json'), JSON.stringify({ models: { [MODEL]: rate, 'gpt-5-mini': rate }, default: rate }));

  const last = [158_000, 162_000, 180_000, 200_000];
  for (let n = 0; n < 10; n++) {
    writeSession(`busy-${n}`, '2026-01-06', { first: n < 5 ? 20_000 : 40_000, last: last[n] ?? 50_000, compactions: n < 3 ? n + 1 : 0 });
  }
  for (let n = 0; n < 21; n++) writeSession(`quiet-${n}`, '2026-01-20', { first: 2_000, last: 2_000 });

  for (let n = 0; n < 5; n++) {
    await copilotSession(`context-${n}`, (ev) => [
      ev('session.start', { sessionId: `copilot-context-${n}`, context: { cwd: CWD, branch: 'main' } }),
      ev('user.message', { content: 'go' }),
      ev('session.context_changed', { reason: 'compaction' }),
      ev('assistant.message', { messageId: 'm1', model: 'gpt-5-mini', content: 'Done.' }),
      ev('session.shutdown', { tokenDetails: { input: { tokenCount: WINDOW }, output: { tokenCount: 10 } } }),
    ]);
  }

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  const { closeConnection } = await import('../src/db/duckdb.js');
  await closeConnection();
});

async function pressure(query: string): Promise<InsightFinding[]> {
  const res = await app.inject({ method: 'GET', url: `/api/analytics/insights?timeZone=UTC&${query}` });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as InsightsResponse).findings.filter((f) => f.detector === 'context-pressure');
}

const FULL = '3 sessions ended with the context window over 80% full';

describe('context-pressure', () => {
  it('reports frequent compactions, nearly full windows and a heavy start of main-thread sessions', async () => {
    const found = await pressure('agent=claude-code&from=2026-01-01&to=2026-01-10');
    const byTitle = new Map(found.map((f) => [f.title, f]));
    expect([...byTitle.keys()].sort()).toEqual([
      FULL,
      '3 sessions of 10 compacted their context',
      `Sessions start with 30k tokens of context (15% of ${MODEL}'s window)`,
    ]);

    const compacted = byTitle.get('3 sessions of 10 compacted their context')!;
    expect(compacted).toMatchObject({ severity: 'high', occurrences: 1 + 2 + 3, sessions: 3 });
    expect(compacted.evidence.map((e) => [e.sessionId, e.detail])).toEqual([
      ['busy-2', '3 compactions'],
      ['busy-1', '2 compactions'],
      ['busy-0', '1 compaction'],
    ]);
    expect(byTitle.get(FULL)!.evidence.map((e) => [e.sessionId, e.detail])).toEqual([
      ['busy-3', '200k tokens, 100% of the window'],
      ['busy-2', '180k tokens, 90% of the window'],
      ['busy-1', '162k tokens, 81% of the window'],
    ]);
  });

  it('stays quiet about compactions in under a tenth of the sessions and about a light median start', async () => {
    const found = await pressure('agent=claude-code&from=2026-01-01&to=2026-01-31');
    expect(found.map((f) => f.title)).toEqual([FULL]);
  });

  it('never reads session-level usage as a context size', async () => {
    const found = await pressure('agent=copilot&from=2026-08-01&to=2026-08-01');
    expect(found.map((f) => f.title)).toEqual(['5 sessions of 5 compacted their context']);
  });
});
