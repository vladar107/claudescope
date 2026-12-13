/**
 * /api/analytics/insights end to end over a real index, on the edges that
 * would make a recommendation wrong:
 *
 *  1. One failure seen with different paths in three sessions is ONE finding;
 *     a failure in two real sessions plus a fork copy is not a pattern (fork
 *     copies are excluded like every per-row count).
 *  2. An interrupted or refused tool call is recorded as a failed result, but
 *     it is not a failure of the call: neither may form a repeated-error
 *     group. A refusal counts once, under denied-calls, even though Claude
 *     Code follows it with an interrupt marker, and under the tool it
 *     answers, not a subagent's call that landed in between.
 *  3. Sessions outside the window never count, and the weekly series covers
 *     every week of the window, zero weeks included.
 *  4. A project-scoped MCP server loads only in its project, so it is unused
 *     only if that project had sessions in the window.
 *  5. A harness whose format can't feed a detector reports it unavailable
 *     with a reason, never as an empty result; `agent` is required.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { InsightsResponse } from '@claudescope/shared';
import { INSIGHT_DETECTORS } from '@claudescope/shared';
import { jsonl } from './helpers.js';
import { bashSession } from './connector-fixtures/freehand.js';

const projectsDir = process.env.CLAUDE_PROJECTS_DIR!;
const CWD = '/tmp/insightsproj';
const RANGE = 'from=2026-01-01&to=2026-01-31&timeZone=UTC';

interface Failure {
  text: string;
  forkedFrom?: string;
  /** The failing call's tool (default Bash). */
  tool?: string;
  /** A subagent calls this tool while the call waits, as a parallel Agent run does. */
  meanwhile?: string;
  /** The user follows the result with an interrupt, as Claude Code writes after a "no". */
  thenInterrupt?: boolean;
}

/** A Claude Code session on `day` whose tool calls fail with `failures`, in order. */
function writeSession(id: string, day: string, failures: Failure[]): void {
  const dir = join(projectsDir, CWD.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const ts = (s: number): string => `${day}T10:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000Z`;
  const rows: unknown[] = [
    { type: 'user', uuid: `${id}-u0`, parentUuid: null, sessionId: id, timestamp: ts(0), cwd: CWD, isSidechain: false, message: { role: 'user', content: 'go' } },
  ];
  failures.forEach((f, i) => {
    const fork = f.forkedFrom ? { forkedFrom: { sessionId: f.forkedFrom, messageUuid: 'x' } } : {};
    const base = { sessionId: id, cwd: CWD, isSidechain: false, ...fork };
    rows.push(
      {
        ...base,
        type: 'assistant',
        uuid: `${id}-a${i}`,
        parentUuid: `${id}-u0`,
        timestamp: ts(4 * i + 1),
        message: {
          id: `msg-${id}-${i}`,
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'tool_use', id: `${id}-t${i}`, name: f.tool ?? 'Bash', input: { command: 'run' } }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    );
    if (f.meanwhile) {
      rows.push({
        ...base,
        isSidechain: true,
        type: 'assistant',
        uuid: `${id}-s${i}`,
        parentUuid: null,
        timestamp: ts(4 * i + 2),
        message: {
          id: `msg-${id}-s${i}`,
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'tool_use', id: `${id}-st${i}`, name: f.meanwhile, input: {} }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      });
    }
    rows.push(
      {
        ...base,
        type: 'user',
        uuid: `${id}-r${i}`,
        parentUuid: `${id}-a${i}`,
        timestamp: ts(4 * i + 3),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${id}-t${i}`, is_error: true, content: f.text }] },
      },
    );
    if (f.thenInterrupt) {
      rows.push({
        ...base,
        type: 'user',
        uuid: `${id}-x${i}`,
        parentUuid: `${id}-r${i}`,
        timestamp: ts(4 * i + 4),
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
      });
    }
  });
  writeFileSync(join(dir, `${id}.jsonl`), jsonl(rows));
}

const MODULE = (n: number): Failure => ({ text: `npm ERR!\nError: Cannot find module '/repo/pkg${n}/index.js'` });
const LOCKED = (forkedFrom?: string): Failure => ({ text: 'fatal: Unable to create index.lock: File exists', forkedFrom });
const INTERRUPTED: Failure = { text: '[Request interrupted by user for tool use]' };
const REFUSED: Failure = {
  text: "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing.",
  tool: 'Edit',
  meanwhile: 'Grep',
  thenInterrupt: true,
};
const INTERRUPTED_TOO: Failure = { ...INTERRUPTED, thenInterrupt: true };

let app: FastifyInstance | undefined;

beforeAll(async () => {
  writeSession('ins-1', '2026-01-06', [MODULE(1), LOCKED(), INTERRUPTED_TOO, REFUSED]);
  writeSession('ins-2', '2026-01-14', [MODULE(2), LOCKED(), INTERRUPTED_TOO, REFUSED]);
  writeSession('ins-3', '2026-01-21', [MODULE(3), INTERRUPTED_TOO, REFUSED]);
  // A fork of ins-2: its copied failure is not a third session.
  writeSession('ins-fork', '2026-01-22', [LOCKED('ins-2')]);
  // Outside the window.
  writeSession('ins-old', '2025-11-03', [MODULE(4)]);
  // Enough sessions for the unused-extension detectors to speak.
  for (let n = 0; n < 7; n++) writeSession(`ins-quiet-${n}`, '2026-01-27', []);
  writeFileSync(
    join(projectsDir, '..', '..', '.claude.json'),
    JSON.stringify({
      mcpServers: { 'idle-global': { command: 'idle' } },
      projects: {
        [CWD]: { mcpServers: { 'idle-here': { command: 'idle' } } },
        '/tmp/no-sessions-here': { mcpServers: { 'idle-elsewhere': { command: 'idle' } } },
      },
    }),
  );

  // FreeHand reaches MCP servers from bash: its one call lands in
  // nested_tool_names, beside the Bash block.
  const freehandSessions = process.env.FREEHAND_SESSIONS_DIR!;
  mkdirSync(freehandSessions, { recursive: true });
  writeFileSync(
    join(freehandSessions, '..', 'config.json'),
    JSON.stringify({ mcp_servers: { 'team.docs': { command: 'docs' }, idle: { command: 'idle' } } }),
  );
  await bashSession('20260801-090000-mcpuse', 'search', `freehand mcp call team.docs search '{"q":"x"}'`, 'found\n');
  for (let n = 0; n < 9; n++) await bashSession(`20260801-090000-quiet${n}`, 'list', 'ls', 'a\n');

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/index.js');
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

async function insights(query: string): Promise<InsightsResponse> {
  const res = await app!.inject({ method: 'GET', url: `/api/analytics/insights?${query}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as InsightsResponse;
}

describe('/api/analytics/insights', () => {
  it('folds one failure across sessions and ignores fork copies, interrupts and refusals', async () => {
    const res = await insights(`agent=claude-code&${RANGE}`);
    const errors = res.findings.filter((f) => f.detector === 'repeated-tool-error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.title).toContain('Cannot find module');
    expect(errors[0]!.sessions).toBe(3);
    expect(errors[0]!.occurrences).toBe(3);
    expect(errors[0]!.evidence.map((e) => e.sessionId)).toEqual(['ins-3', 'ins-2', 'ins-1']);
    expect(errors[0]!.targets.map((t) => t.kind)).toEqual(['instructions', 'instructions', 'hooks', 'hooks']);
  });

  it('counts refusals once, under the refused call\'s own tool', async () => {
    const res = await insights(`agent=claude-code&${RANGE}`);
    const denied = res.findings.filter((f) => f.detector === 'denied-calls');
    expect(denied.map((f) => [f.title, f.occurrences, f.sessions])).toEqual([['You refused 3 Edit calls', 3, 3]]);
    const interrupts = res.findings.filter((f) => f.detector === 'interrupts');
    expect(interrupts.map((f) => [f.title, f.occurrences])).toEqual([['Interrupted 3 times during Bash calls', 3]]);
  });

  it('reports a project MCP server unused only where its project had sessions', async () => {
    const res = await insights(`agent=claude-code&${RANGE}`);
    const mcp = res.findings.find((f) => f.detector === 'unused-mcp');
    expect(mcp?.subjects).toEqual(['idle-global', `idle-here (${CWD})`]);
  });

  it('credits an MCP call a wrapper made without counting it as a tool call', async () => {
    const res = await insights('agent=freehand&from=2026-07-27&to=2026-08-02&timeZone=UTC');
    expect(res.detectors.find((d) => d.detector === 'unused-mcp')?.available).toBe(true);
    expect(res.findings.find((f) => f.detector === 'unused-mcp')?.subjects).toEqual(['idle']);
    const tools = await app!.inject({ method: 'GET', url: '/api/analytics/tools?agent=freehand&from=2026-07-27&to=2026-08-02&timeZone=UTC' });
    expect(tools.body).not.toContain('mcp__');
  });

  it('counts only sessions in the window and reports every week of it', async () => {
    const res = await insights(`agent=claude-code&${RANGE}`);
    expect(res.sessions).toBe(11);
    const weekly = res.findings.find((f) => f.detector === 'repeated-tool-error')!.weekly;
    expect(weekly.map((w) => w.week)).toEqual(['2025-12-29', '2026-01-05', '2026-01-12', '2026-01-19', '2026-01-26']);
    expect(weekly.map((w) => w.count)).toEqual([0, 1, 1, 1, 0]);
  });

  it('answers a window that ends before it starts with no sessions, not an error', async () => {
    const res = await insights('agent=claude-code&from=2026-01-31&to=2026-01-01&timeZone=UTC');
    expect([res.sessions, res.findings.length]).toEqual([0, 0]);
  });

  it('lists every detector, with a reason for each one the harness cannot feed', async () => {
    for (const agent of ['claude-code', 'junie']) {
      const res = await insights(`agent=${agent}&${RANGE}`);
      expect(res.detectors.map((d) => d.detector)).toEqual([...INSIGHT_DETECTORS]);
      for (const d of res.detectors.filter((x) => !x.available)) expect(d.reason, `${agent} ${d.detector}`).toBeTruthy();
    }
    const junie = await insights(`agent=junie&${RANGE}`);
    expect(junie.detectors.find((d) => d.detector === 'repeated-tool-error')?.available).toBe(false);
  });

  it('requires a known agent', async () => {
    for (const query of ['', 'agent=nope', `agent=${encodeURIComponent("' OR 1=1 --")}`]) {
      const res = await app!.inject({ method: 'GET', url: `/api/analytics/insights?${query}&${RANGE}` });
      expect(res.statusCode, query).toBe(400);
    }
  });
});
