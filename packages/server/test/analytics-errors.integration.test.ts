import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AgentComparisonResponse, ErrorAnalyticsResponse } from '@claudescope/shared';
import { projectIdFromCwd } from '../src/data/projects/id.js';
import { jsonl } from './helpers.js';
import { a2ux, ts } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-errs-'));
const projectsDir = join(work, 'projects');
const junieDir = join(work, 'junie');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.JUNIE_SESSIONS_DIR = junieDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const CWD = '/tmp/errsproj';

function claudeLine(type: 'user' | 'assistant', uuid: string, parent: string | null, sec: number, message: unknown, isSidechain = false): unknown {
  return {
    type,
    uuid,
    parentUuid: parent,
    sessionId: 'errs-claude-1',
    timestamp: ts(sec),
    cwd: CWD,
    isSidechain,
    message,
  };
}

function writeClaudeFixture(): void {
  const dir = join(projectsDir, '-tmp-errsproj');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'errs-claude-1.jsonl'),
    jsonl([
      claudeLine('user', 'u0', null, 0, { role: 'user', content: 'run the tests' }),
      claudeLine('assistant', 'a1', 'u0', 1, {
        role: 'assistant',
        model: 'claude-opus-4-8',
        id: 'msg_a1',
        content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      claudeLine('user', 'u2', 'a1', 2, {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'FAIL' }],
      }),
      claudeLine('assistant', 'a3', 'u2', 3, {
        role: 'assistant',
        model: 'claude-opus-4-8',
        id: 'msg_a3',
        content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: `${CWD}/a.ts` } }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      claudeLine('user', 'u4', 'a3', 4, {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }],
      }),
      claudeLine('user', 'u5', 'u4', 5, {
        role: 'user',
        content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }],
      }),
      claudeLine('user', 'u6', 'u5', 6, {
        role: 'user',
        content: 'earlier we discussed the [Request interrupted by user] marker semantics',
      }),
      claudeLine('user', 's1', null, 7, { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }, true),
    ]),
  );
}

function writeJunieFixture(): void {
  const id = 'session-260101-100000-errs';
  const dir = join(junieDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(junieDir, 'index.jsonl'),
    jsonl([
      {
        sessionId: id,
        createdAt: Date.UTC(2026, 0, 1, 10, 0, 0),
        updatedAt: Date.UTC(2026, 0, 1, 10, 0, 9),
        projectDir: '/tmp/junie-errsproj',
        taskName: 'junie errors fixture',
      },
    ]),
  );
  writeFileSync(
    join(dir, 'events.jsonl'),
    jsonl([
      { kind: 'UserPromptEvent', prompt: 'poke around' },
      { kind: 'SendToAgentEvent' },
      a2ux({ kind: 'ToolBlockUpdatedEvent', stepId: 's1', text: 'Open a.txt', status: 'IN_PROGRESS' }, 1),
      a2ux(
        {
          kind: 'ViewFilesBlockUpdatedEvent',
          stepId: 's1',
          status: 'COMPLETED',
          files: [{ relativePath: 'a.txt', lineFrom: 1, lineTo: 2 }],
          details: 'looked',
        },
        2,
      ),
      a2ux({ kind: 'TerminalBlockUpdatedEvent', stepId: 's2', status: 'IN_PROGRESS', command: 'ls' }, 3),
      a2ux({ kind: 'TerminalBlockUpdatedEvent', stepId: 's2', status: 'COMPLETED', details: 'a.txt' }, 4),
    ]),
  );
}

let app: FastifyInstance | undefined;

beforeAll(async () => {
  writeClaudeFixture();
  writeJunieFixture();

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
  rmSync(work, { recursive: true, force: true });
});

async function fetchErrors(query = ''): Promise<ErrorAnalyticsResponse> {
  const res = await app!.inject({ method: 'GET', url: `/api/analytics/errors${query}` });
  expect(res.statusCode).toBe(200);
  return res.json() as ErrorAnalyticsResponse;
}

describe('/api/analytics/errors', () => {
  it('counts Claude Code is_error results and keeps a real error rate', async () => {
    const { rows } = await fetchErrors();
    const claude = rows.find((r) => r.connectorId === 'claude-code');
    expect(claude).toBeDefined();
    expect(claude!.toolCalls).toBe(2);
    expect(claude!.toolErrors).toBe(1);
    expect(claude!.errorRate).toBeCloseTo(0.5);
  });

  it('surfaces Junie tool errors as null (no signal), never 0', async () => {
    const { rows } = await fetchErrors();
    const junie = rows.find((r) => r.connectorId === 'junie');
    expect(junie).toBeDefined();
    expect(junie!.toolCalls).toBeGreaterThan(0);
    expect(junie!.toolErrors).toBeNull();
    expect(junie!.errorRate).toBeNull();
    expect(junie!.availabilityNote).toMatch(/no error signal/i);

    const agents = (await app!.inject({ method: 'GET', url: '/api/analytics/agents' })).json() as AgentComparisonResponse;
    expect(agents.rows.find((r) => r.connectorId === 'junie')).toMatchObject({ toolErrors: null, errorRate: null });
  });

  it('counts the genuine interrupt but not a mid-text quote of the marker or the copy in a subagent thread', async () => {
    const { rows } = await fetchErrors();
    const claude = rows.find((r) => r.connectorId === 'claude-code')!;
    expect(claude.interrupts).toBe(1);
    expect(claude.interruptsPerSession).toBeCloseTo(1);
    const junie = rows.find((r) => r.connectorId === 'junie')!;
    expect(junie.interrupts).toBeNull();
    expect(junie.interruptsPerSession).toBeNull();
  });

  it('scopes by project slug', async () => {
    const { rows } = await fetchErrors(`?project=${projectIdFromCwd(CWD)}`);
    expect(rows.map((r) => r.connectorId)).toEqual(['claude-code']);
  });
});
