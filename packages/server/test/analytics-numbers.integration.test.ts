import { dirname, join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DigestResponse, ImpactResponse, ProjectMeta, SessionEfficiencyResponse, SessionMeta } from '@claudescope/shared';
import { session as copilotSession } from './connector-fixtures/copilot.js';
import { jsonl } from './helpers.js';

type Row = Record<string, unknown>;

// Dollars per million input tokens; output and cache are free, so a cost is input × rate.
const free = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
const PRICING = { models: { dear: { ...free, input: 100 }, cheap: { ...free, input: 1 }, 'gpt-5-mini': free }, default: free };

const SHARED = '/w/shared';

function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function claude(sessionId: string, cwd: string, rows: Row[]): void {
  const full = rows.map((r) => ({ parentUuid: null, sessionId, cwd, isSidechain: false, gitBranch: 'main', ...r }));
  put(join(process.env.CLAUDE_PROJECTS_DIR!, cwd.replaceAll('/', '-'), `${sessionId}.jsonl`), jsonl(full));
}

const user = (uuid: string, timestamp: string): Row => ({ type: 'user', uuid, timestamp, message: { role: 'user', content: 'go' } });
const reply = (uuid: string, timestamp: string, model: string, input: number, tools: Row[] = [], id = `msg-${uuid}`): Row => ({
  type: 'assistant',
  uuid,
  timestamp,
  message: { id, role: 'assistant', model, content: [{ type: 'text', text: 'ok' }, ...tools], usage: { input_tokens: input, output_tokens: 0 } },
});
const edit = (id: string, file: string, before: string, after: string): Row => ({
  type: 'tool_use', id, name: 'Edit', input: { file_path: file, old_string: [...before].join('\n'), new_string: [...after].join('\n') },
});

async function writeWorld(): Promise<void> {
  put(join(process.env.CLAUDESCOPE_HOME!, 'pricing.json'), JSON.stringify(PRICING));

  // One API call split over two rows, then a second day on another branch.
  const dear = [
    user('d-u1', '2026-06-01T10:00:00.000Z'),
    reply('d-a1', '2026-06-01T10:00:10.000Z', 'dear', 1000, [], 'msg-d1'),
    reply('d-a1b', '2026-06-01T10:00:10.000Z', 'dear', 1000, [edit('t1', '/w/dear/x.ts', 'a', 'abcdef')], 'msg-d1'),
    {
      ...reply('d-a2', '2026-06-02T10:00:00.000Z', 'dear', 1000, [edit('t2', '/w/dear/y.ts', 'k', 'l'), edit('t3', '/w/dear/y.ts', 'm', 'n')]),
      gitBranch: 'feat/second',
    },
  ];
  claude('dear', '/w/dear', dear);
  claude('dear-fork', '/w/dear', [
    ...dear.map((r) => ({ ...r, forkedFrom: { sessionId: 'dear', messageUuid: r.uuid } })),
    user('f-u1', '2026-06-04T10:00:00.000Z'),
    reply('f-a1', '2026-06-04T10:00:10.000Z', 'dear', 500),
  ]);

  // The first prompt is already 2 July in Amsterdam, the day before the second.
  const cheap: [string, Row[]][] = [
    ['2026-07-01T22:30:00.000Z', [edit('t1', '/w/cheap/z.ts', 'pqrst', 'w')]],
    ['2026-07-03T10:00:00.000Z', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]],
    ['2026-07-06T10:00:00.000Z', []],
  ];
  cheap.forEach(([at, tools], n) => claude(`cheap-${n}`, '/w/cheap', [user(`c${n}-u`, at), reply(`c${n}-a`, at, 'cheap', 10_000, tools)]));

  await copilotSession('numbers', (ev) => [
    ev('session.start', { sessionId: 'copilot-numbers', context: { cwd: SHARED, branch: 'main' } }),
    ev('user.message', { content: 'go' }),
    ev('session.context_changed', { reason: 'compaction' }),
    ev('assistant.message', { messageId: 'm1', model: 'gpt-5-mini', content: 'Done.' }),
    ev('session.shutdown', { tokenDetails: { input: { tokenCount: 300 }, output: { tokenCount: 0 } } }),
  ]);

  const junieDir = process.env.JUNIE_SESSIONS_DIR!;
  const ids = ['session-260810-100000-one', 'session-260810-100000-two'];
  const start = Date.UTC(2026, 7, 10, 10);
  put(join(junieDir, 'index.jsonl'), jsonl(ids.map((sessionId) => ({ sessionId, createdAt: start, updatedAt: start + 9000, projectDir: SHARED, taskName: sessionId }))));
  for (const id of ids) {
    const agentEvent = { kind: 'ResultBlockUpdatedEvent', stepId: 'r', cancelled: false, result: 'done', changes: [] };
    put(join(junieDir, id, 'events.jsonl'), jsonl([
      { kind: 'UserPromptEvent', prompt: 'go' },
      { kind: 'SendToAgentEvent' },
      { kind: 'SessionA2uxEvent', event: { state: 'IN_PROGRESS', agentEvent }, timestampMs: start + 5000 },
    ]));
  }
}

let app: FastifyInstance;
beforeAll(async () => {
  await writeWorld();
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

async function get<T>(url: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as T;
}

describe('digest', () => {
  const digest = (query = '') => get<DigestResponse>(`/api/analytics/digest?from=2026-06-01&to=2026-08-31&${query}`);

  it('counts each billed response, call and edit once, and ranks projects by cost and agents by sessions', async () => {
    const d = await digest();
    expect(d.totals).toMatchObject({ sessions: 8, activeProjects: 3, responses: 2 + 1 + 3 + 1 + 2, totalTokens: 2000 + 500 + 30_000 + 300 });
    expect(d.totals.costUsd).toBeCloseTo(0.28, 12);
    expect(d.topProjects.map((p) => [p.cwd, p.sessions, p.totalTokens])).toEqual([
      ['/w/dear', 2, 2500],
      ['/w/cheap', 3, 30_000],
      [SHARED, 3, 300],
    ]);
    expect(d.models.slice(0, 2)).toEqual([{ key: 'cheap', count: 3 }, { key: 'dear', count: 3 }]);
    expect(d.topTools).toEqual([{ key: 'Edit', count: 4 }, { key: 'Bash', count: 1 }]);
    expect(d.agents).toEqual([{ key: 'claude-code', count: 5 }, { key: 'junie', count: 2 }, { key: 'copilot', count: 1 }]);
    expect(d.biggestSession).toMatchObject({ id: 'dear', totalTokens: 2000 });
  });

  it('counts a forked edit once and lists the most changed files first', async () => {
    expect((await digest()).impact).toEqual({
      additions: 8, deletions: 7, edits: 4, filesTouched: 3,
      topFiles: [
        { path: '/w/cheap/z.ts', additions: 1, deletions: 5 },
        { path: '/w/dear/x.ts', additions: 5, deletions: 0 },
        { path: '/w/dear/y.ts', additions: 2, deletions: 2 },
      ],
    });
  });

  it('names an agent without an error signal only when it made tool calls', async () => {
    expect((await digest()).errors).toEqual({ toolCalls: 5, toolErrors: 0, errorRate: 0, unknownAgents: [] });
  });

  it('counts streak days in the asked time zone', async () => {
    expect((await digest('timeZone=UTC')).streak.longest).toBe(1);
    expect((await digest('timeZone=Europe%2FAmsterdam')).streak.longest).toBe(2);
  });
});

describe('impact', () => {
  const rows = async (groupBy: string) =>
    (await get<ImpactResponse>(`/api/analytics/impact?groupBy=${groupBy}&timeZone=UTC`)).rows.map((r) => [r.key, r.additions, r.deletions]);

  it('puts an edit on the day it was made, not on the first day of its session, most changed lines first', async () => {
    expect(await rows('day')).toEqual([['2026-07-01', 1, 5], ['2026-06-01', 5, 0], ['2026-06-02', 2, 2]]);
    expect(await rows('file')).toEqual([['/w/cheap/z.ts', 1, 5], ['/w/dear/x.ts', 5, 0], ['/w/dear/y.ts', 2, 2]]);
  });
});

describe('session efficiency', () => {
  it('reports what each format records, leaving out copied calls', async () => {
    const { rows } = await get<SessionEfficiencyResponse>('/api/analytics/sessions?minResponses=1');
    const byId = new Map(rows.map((r) => [r.sessionId, r]));
    expect(byId.get('dear')).toMatchObject({ responses: 2, toolCallCount: 3, durationMs: 86_400_000, contextTokens: 1000, compactionCount: 0 });
    expect(byId.get('dear-fork')).toMatchObject({ responses: 1, toolCallCount: 0, totalTokens: 500 });
    expect(byId.get('copilot-numbers')).toMatchObject({ contextTokens: null, compactionCount: 1 });
    expect(byId.get('session-260810-100000-one')).toMatchObject({ contextTokens: null, compactionCount: null });
  });

  it('summarizes the cost of all sessions', async () => {
    const { summary } = await get<SessionEfficiencyResponse>('/api/analytics/sessions?minResponses=1');
    expect(summary.sessionCount).toBe(8);
    expect(summary.totalCostUsd).toBeCloseTo(0.28, 12);
    expect(summary.top3CostUsd).toBeCloseTo(0.2 + 0.05 + 0.01, 12);
    // Costs in order: 0, 0, 0, 0.01, 0.01, 0.01, 0.05, 0.2.
    expect(summary.columns.costUsd.q1).toBeCloseTo(0, 12);
    expect(summary.columns.costUsd.median).toBeCloseTo(0.01, 12);
    expect(summary.columns.costUsd.q3).toBeCloseTo(0.02, 12);
  });
});

describe('projects and sessions', () => {
  it('lists the last active project first, and its agents by tokens', async () => {
    const projects = await get<ProjectMeta[]>('/api/projects');
    expect(projects.map((p) => p.cwd)).toEqual([SHARED, '/w/cheap', '/w/dear']);
    expect(projects[0]!.connectorIds).toEqual(['copilot', 'junie']);
    expect(projects[2]!.totalCostUsd).toBeCloseTo(0.25, 12);
  });

  it('shows the branch a session ended on', async () => {
    const sessions = await get<SessionMeta[]>('/api/sessions');
    expect(sessions.find((s) => s.id === 'dear')!.gitBranch).toBe('feat/second');
  });
});
