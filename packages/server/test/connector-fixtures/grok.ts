import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { at, jsonl } from '../helpers.js';
import { AGENT, MCP_TOOL, SKILL, sourceDir, type SignalFixtures } from './shared.js';

async function session(
  id: string,
  cwd: string,
  title: string,
  history: unknown[],
  extraFiles: Record<string, unknown> = {},
  updates: unknown[] = [],
): Promise<CanonicalRow[]> {
  const dir = join(sourceDir('GROK_SESSIONS_DIR'), encodeURIComponent(cwd), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'summary.json'),
    JSON.stringify({ info: { id, cwd }, created_at: at(0), updated_at: at(9), current_model_id: 'grok-4.5', generated_title: title }),
  );
  for (const [rel, body] of Object.entries(extraFiles)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), JSON.stringify(body));
  }
  if (updates.length > 0) writeFileSync(join(dir, 'updates.jsonl'), jsonl(updates));
  const file = join(dir, 'chat_history.jsonl');
  writeFileSync(file, jsonl(history));
  const { parseGrokSession, toCanonicalRows } = await import('../../src/connectors/grok/normalize.js');
  return toCanonicalRows(parseGrokSession(file)!, file);
}

const callUpdate = (toolCallId: string, extra: Record<string, unknown>) => ({
  timestamp: Math.floor(Date.parse(at(3)) / 1000),
  method: 'session/update',
  params: {
    sessionId: 'x',
    update: { sessionUpdate: 'tool_call_update', toolCallId, ...extra },
    _meta: { agentTimestampMs: Date.parse(at(3)) },
  },
});

/** The updates Grok writes for one executed MCP call: progress without an output, then the result. */
export const grokMcpUpdates = (toolCallId: string, server: string, tool: string, failed = false): unknown[] => [
  callUpdate(toolCallId, { status: 'in_progress' }),
  callUpdate(toolCallId, {
    status: failed ? 'failed' : 'completed',
    rawOutput: { type: 'MCP', tool_name: tool, server_name: server, output: { OkayOutput: 'ok' }, ...(failed ? { is_error: true } : {}) },
  }),
];

/** One response calling `use_tool` once per entry of `calls`, with ids `call-g0`, `call-g1`, … */
export const grokUseToolSession = (id: string, calls: Record<string, unknown>[], updates: unknown[] = []): Promise<CanonicalRow[]> =>
  session(
    id,
    '/tmp/mcpproj',
    'Use the MCP tools',
    [
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\nsearch the docs\n</user_query>' }] },
      { type: 'assistant', content: 'Searching.', model_id: 'grok-4.5', tool_calls: calls.map((args, i) => (
        { id: `call-g${i}`, name: 'use_tool', arguments: JSON.stringify(args) }
      )) },
      ...calls.map((_, i) => ({ type: 'tool_result', tool_call_id: `call-g${i}`, content: 'ok' })),
    ],
    {},
    updates,
  );

const GROK_MCP_SERVER = 'team_docs';

export const grokFixtures: SignalFixtures = {
  toolError: () =>
    session('grok-fail-1', '/tmp/errproj', 'Build it', [
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\nbuild it\n</user_query>' }] },
      { type: 'assistant', content: 'Building.', model_id: 'grok-4.5', tool_calls: [
        { id: 'call-g0', name: 'run_terminal_command', arguments: JSON.stringify({ command: 'npm run build' }) },
      ] },
      { type: 'tool_result', tool_call_id: 'call-g0', content: 'sh: vitest: command not found' },
    ]),

  skillLoad: () =>
    session('grok-skill-1', '/tmp/skillproj', 'Use a skill', [
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\nwhat time is it\n</user_query>' }] },
      { type: 'assistant', content: 'Checking.', model_id: 'grok-4.5', tool_calls: [
        { id: 'call-g0', name: 'skill', arguments: JSON.stringify({ skill: SKILL }) },
      ] },
      { type: 'tool_result', tool_call_id: 'call-g0', content: 'skill loaded' },
    ]),
  skillLoadShape: 'native-call',

  subagentSpawn: () =>
    session(
      'grok-sub-1',
      '/tmp/subproj',
      'Spawn a subagent',
      [
        { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\nmap the caves\n</user_query>' }] },
        { type: 'assistant', content: 'Spawning.', model_id: 'grok-4.5', tool_calls: [
          { id: 'call-g0', name: 'spawn_subagent', arguments: JSON.stringify({ description: 'Map the caves', prompt: 'Map the caves.' }) },
        ] },
        { type: 'tool_result', tool_call_id: 'call-g0', content: 'subagent_id: grok-sub-child\nstatus: started' },
      ],
      {
        'subagents/grok-sub-child/meta.json': { subagent_id: 'grok-sub-child', parent_session_id: 'grok-sub-1', child_session_id: 'grok-sub-child', subagent_type: AGENT, description: 'Map the caves', prompt: 'Map the caves.' },
      },
    ),

  mcpCall: () =>
    grokUseToolSession(
      'grok-mcp-1',
      [{ tool_name: `${GROK_MCP_SERVER}__${MCP_TOOL}`, tool_input: { q: 'x' } }],
      grokMcpUpdates('call-g0', GROK_MCP_SERVER, MCP_TOOL),
    ),
  mcpServer: GROK_MCP_SERVER,
};
