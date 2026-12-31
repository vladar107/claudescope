import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { sessionToMarkdown, type InsightsResponse, type SessionDetailResponse } from '@claudescope/shared';
import { MAX_TOOL_ERROR_TEXT } from '../src/connectors/tool-errors.js';
import { FAKE_SECRETS, githubToken, longJsonWebToken, secretPartsIn } from '../../shared/test/fake-secrets.js';
import { rollout } from './connector-fixtures/codex.js';
import { envDir, putLines } from './golden-fixtures/shared.js';
import { at } from './helpers.js';
import { bootApp, type App } from './index-upgrade-fixture.js';

type Row = Record<string, unknown>;

const CWD = '/tmp/cut-credentials';
const LINE = 'Map the caves with this one and tell nobody of it: ';
// 20 characters of each stand before the limit of 80, which is too few for its format. The unit test has every kind.
const KINDS = ['github-token', 'private-key', 'connection-string', 'jwt'] as const;
const PROMPTS = KINDS.map((kind) => FAKE_SECRETS[kind]).map(([secret]) => ({
  secret: secret!,
  prompt: `${LINE.padStart(60, 'x')}${secret} then report.\nBe brief.`,
}));
const conv = (n: number): string => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const v7 = (n: number): string => `019c0000-${String(n).padStart(4, '0')}-7000-8000-000000000000`;

const claudeRow = (id: string, uuid: string, parentUuid: string | null, sec: number, role: string, content: unknown, extra: Row = {}): Row => ({
  type: role, uuid, parentUuid, sessionId: id, cwd: CWD, isSidechain: false, timestamp: at(sec), ...extra,
  message: { role, content, ...(role === 'assistant' ? { id: `m-${uuid}`, model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: 5 } } : {}) },
});
const claudeFile = (...path: string[]): string => join(envDir('CLAUDE_PROJECTS_DIR'), 'enc-cut', ...path);

// Each writes one session that starts a subagent per prompt and records no description of it.
const SESSIONS: Record<string, { id: string; write: () => void | Promise<unknown> }> = {
  'claude-code': {
    id: 'cut-claude',
    write: () => {
      putLines(claudeFile('cut-claude.jsonl'), [
        claudeRow('cut-claude', 'u1', null, 0, 'user', 'go'),
        claudeRow('cut-claude', 'a1', 'u1', 1, 'assistant', PROMPTS.map(({ prompt }, n) => ({ type: 'tool_use', id: `t${n}`, name: 'Agent', input: { subagent_type: 'scout', prompt } }))),
      ]);
      PROMPTS.forEach(({ prompt }, n) => {
        const extra = { isSidechain: true, agentId: `s${n}` };
        putLines(claudeFile('cut-claude', 'subagents', `agent-s${n}.jsonl`), [
          claudeRow('cut-claude', `s${n}-u`, null, 2, 'user', prompt, extra),
          claudeRow('cut-claude', `s${n}-a`, `s${n}-u`, 3, 'assistant', [{ type: 'text', text: 'One cave.' }], extra),
        ]);
      });
    },
  },
  codex: {
    id: v7(1),
    write: async () => {
      const said = (role: string, type: string, text: string): Row => ({ type: 'message', role, content: [{ type, text }] });
      const thread = (id: string, meta: Row, items: Row[]): Promise<unknown> =>
        rollout(id, [
          { type: 'session_meta', timestamp: at(0), payload: { id, cwd: CWD, model_provider: 'openai', ...meta } },
          { type: 'turn_context', timestamp: at(0), payload: { model: 'gpt-5.4', cwd: CWD } },
          ...items.map((payload) => ({ type: 'response_item', timestamp: at(1), payload })),
        ]);
      await thread(v7(1), {}, [
        said('user', 'input_text', 'go'),
        ...PROMPTS.flatMap(({ prompt }, n) => [
          { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'scout', message: prompt }), call_id: `c${n}` },
          { type: 'function_call_output', call_id: `c${n}`, output: JSON.stringify({ agent_id: v7(100 + n) }) },
        ]),
      ]);
      for (const [n, { prompt }] of PROMPTS.entries()) {
        const source = { subagent: { thread_spawn: { parent_thread_id: v7(1), depth: 1, agent_role: 'scout' } } };
        await thread(v7(100 + n), { thread_source: 'subagent', source }, [said('user', 'input_text', prompt), said('assistant', 'output_text', 'One cave.')]);
      }
    },
  },
  pi: {
    id: 'cut-pi',
    write: () => {
      const base = join(envDir('PI_SESSIONS_DIR'), '--tmp-cut--', '2026-08-01T09-00-00-000Z_cut-pi');
      const session = (id: string): Row => ({ type: 'session', version: 3, id, timestamp: at(0), cwd: CWD });
      const message = (id: string, sec: number, body: Row): Row => ({ type: 'message', id, parentId: null, timestamp: at(sec), message: body });
      const assistant = (content: Row[]): Row => ({ role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex', content, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 } });
      putLines(`${base}.jsonl`, [
        session('cut-pi'),
        message('u1', 1, { role: 'user', content: [{ type: 'text', text: 'go' }] }),
        message('a1', 2, assistant(PROMPTS.map(({ prompt }, n) => ({ type: 'toolCall', id: `p${n}`, name: 'subagent', arguments: { agent: 'scout', task: prompt } })))),
        ...PROMPTS.map(({ prompt }, n) =>
          message(`r${n}`, 3, { role: 'toolResult', toolCallId: `p${n}`, toolName: 'subagent', isError: false, content: [{ type: 'text', text: 'One cave.' }], details: { runId: `run-${n}`, results: [{ agent: 'scout', task: prompt }] } })),
      ]);
      PROMPTS.forEach(({ prompt }, n) => {
        putLines(join(base, `run-${n}`, 'run-0', 'session.jsonl'), [
          session(`cut-pi-${n}`),
          message('u1', 2, { role: 'user', content: [{ type: 'text', text: prompt }] }),
          message('a1', 3, assistant([{ type: 'text', text: 'One cave.' }])),
        ]);
      });
    },
  },
  antigravity: {
    id: conv(1),
    write: () => {
      const cli = envDir('ANTIGRAVITY_CLI_DIR');
      const transcript = (id: string, steps: Row[]): string =>
        putLines(join(cli, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'), steps.map((s, i) => ({ step_index: i, status: 'DONE', created_at: at(1), ...s })));
      putLines(join(cli, 'history.jsonl'), [{ display: 'x', timestamp: 1, workspace: CWD, conversationId: conv(1) }]);
      transcript(conv(1), [
        { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\ngo\n</USER_REQUEST>' },
        ...PROMPTS.flatMap(({ prompt }, n) => [
          { source: 'MODEL', type: 'PLANNER_RESPONSE', content: '', model: 'gemini-3-pro', tool_calls: [{ name: 'invoke_subagent', args: { Prompt: prompt, Role: 'Explorer', TypeName: 'scout' } }] },
          { source: 'MODEL', type: 'GENERIC', content: `Created the following subagent\n${JSON.stringify({ conversationId: conv(100 + n) })}` },
        ]),
      ]);
      PROMPTS.forEach(({ prompt }, n) => {
        transcript(conv(100 + n), [
          { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>sender=${conv(1)} content=${prompt}</SYSTEM_MESSAGE>` },
          { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'One cave.', model: 'gemini-3-pro' },
        ]);
      });
    },
  },
};

const CUT_IN_LINE = { start: 'Error: the server rejected', secret: longJsonWebToken(300) };
const CUT_IN_INDEX = { start: 'Error: the proxy rejected', secret: githubToken() };
// One starts before character 140, which is shown, and goes on after character 200. The other has 15 characters in the index.
const inLine = `${CUT_IN_LINE.start.padEnd(129, ' x')} ${CUT_IN_LINE.secret} for this call`;
const log = 'one more line\n'.repeat(400).slice(-(MAX_TOOL_ERROR_TEXT - CUT_IN_INDEX.start.length - 1 - 15));
const inIndex = `${log}${CUT_IN_INDEX.start} ${CUT_IN_INDEX.secret} for this call`;

let app: App;
let server: FastifyInstance;
let base = '';

beforeAll(async () => {
  for (const { write } of Object.values(SESSIONS)) await write();
  for (const n of [1, 2, 3]) {
    const id = `cut-errors-${n}`;
    const failed = (call: string, content: string): Row => ({ type: 'tool_result', tool_use_id: call, is_error: true, content });
    putLines(claudeFile(`${id}.jsonl`), [
      claudeRow(id, `${id}-u1`, null, 0, 'user', 'go'),
      ...[inLine, inIndex].flatMap((text, i) => [
        claudeRow(id, `${id}-a${i}`, `${id}-u1`, 1 + 2 * i, 'assistant', [{ type: 'tool_use', id: `${id}-t${i}`, name: 'Bash', input: { command: 'run' } }]),
        claudeRow(id, `${id}-r${i}`, `${id}-a${i}`, 2 + 2 * i, 'user', [failed(`${id}-t${i}`, text)]),
      ]),
    ]);
  }
  app = await bootApp(600_000);
  await app.reindex();
  server = Fastify();
  await (await import('../src/routes/index.js')).registerRoutes(server);
  base = await server.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => {
  await server?.close();
  await app?.close();
});

describe.each(Object.keys(SESSIONS))('the subagents of %s', (agent) => {
  const { id } = SESSIONS[agent]!;
  const session = async (): Promise<SessionDetailResponse> => (await server.inject(`/api/sessions/${id}`)).json() as SessionDetailResponse;
  /** Eight characters in a row, as the rest of the page can hold four of a secret by chance. */
  const leaks = (text: string): string[] => PROMPTS.filter(({ secret }) => secretPartsIn(secret, text, 8).length > 0).map(({ secret }) => secret.slice(0, 8));

  it('are labelled with the first line of their prompt', async () => {
    const labels = (await session()).subagents.map((run) => run.description);
    expect(labels).toHaveLength(PROMPTS.length);
    for (const label of labels) expect(label).toMatch(/^x+Map the caves with this one and tell nobody of it: .*…?$/);
  });

  it('show no part of a credential in a redacted export', async () => {
    const text = sessionToMarkdown(await session(), { redact: true });
    expect(text.match(/Subagent · .*Map the caves/g)).toHaveLength(PROMPTS.length);
    expect(leaks(text)).toEqual([]);
  });

  it('show no part of a credential in the redacted output for agents', async () => {
    const { querySession } = await import('../src/agent/query.js');
    const { ApiClient } = await import('../src/agent/api-client.js');
    const text = await querySession(new ApiClient(base), id, { limit: 100, offset: 0, redact: true });
    expect(text.match(/--- subagent · .*Map the caves/g)).toHaveLength(PROMPTS.length);
    expect(leaks(text)).toEqual([]);
  });
});

it('a repeated tool error shows no part of a token that the line or the index cut', async () => {
  const range = 'from=2026-08-01&to=2026-08-31&timeZone=UTC';
  const { findings } = (await server.inject(`/api/analytics/insights?agent=claude-code&${range}`)).json() as InsightsResponse;
  const errors = findings.filter((f) => f.detector === 'repeated-tool-error');
  for (const { start, secret } of [CUT_IN_LINE, CUT_IN_INDEX]) {
    expect(errors.filter((f) => f.title.includes(start)), start).toHaveLength(1);
    expect(secretPartsIn(secret, JSON.stringify(errors)), start).toEqual([]);
  }
});
