import { join } from 'node:path';
import { nameLine, namesFile } from '../codex-names-fixture.js';
import { ACME, BETA, clock, envDir, putLines, type Clock } from './shared.js';

type Rec = { type: string; payload: Record<string, unknown> };

export const codexId = (n: number): string => `019c0000-${String(n).padStart(4, '0')}-7000-8000-000000000000`;

const item = (payload: Record<string, unknown>): Rec => ({ type: 'response_item', payload });
const event = (payload: Record<string, unknown>): Rec => ({ type: 'event_msg', payload });
const meta = (payload: Record<string, unknown>): Rec => ({ type: 'session_meta', payload: { model_provider: 'openai', cwd: ACME, ...payload } });
const said = (role: string, text: string): Rec =>
  item({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] });
const fn = (call_id: string, name: string, args: unknown): Rec =>
  item({ type: 'function_call', name, arguments: JSON.stringify(args), call_id });
const out = (call_id: string, output: unknown): Rec => item({ type: 'function_call_output', call_id, output });
const custom = (call_id: string, name: string, input: string): Rec => item({ type: 'custom_tool_call', name, call_id, input });
const customOut = (call_id: string, output: unknown): Rec => item({ type: 'custom_tool_call_output', call_id, output });
const exec = (exit: number, body: string): string =>
  `Chunk ID: a1\nWall time: 0.1 seconds\nProcess exited with code ${exit}\nOutput:\n${body}`;
const turn = (turn_id: string, extra: Record<string, unknown> = {}): Rec[] => [
  event({ type: 'task_started', turn_id }),
  { type: 'turn_context', payload: { turn_id, model: 'gpt-5.4', cwd: ACME, ...extra } },
];

function usage(total: number, input: number, cached: number, output: number): Rec {
  return event({
    type: 'token_count',
    info: {
      total_token_usage: { total_tokens: total },
      last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output },
    },
  });
}

function rollout(day: string, id: string, at: Clock, rows: Rec[]): void {
  putLines(
    join(envDir('CODEX_SESSIONS_DIR'), '2026', '07', day, `rollout-2026-07-${day}T10-00-00-${id}.jsonl`),
    rows.map((r, i) => ({ timestamp: at(i), ...r })),
  );
}

const PATCH = [
  '*** Begin Patch',
  `*** Add File: ${ACME}/rates.ts`,
  '+export const rate = 1;',
  `*** Update File: ${ACME}/app.ts`,
  '@@',
  '-const app = 2;',
  '+const app = 3;',
  '*** End Patch',
].join('\n');
const REJECTED_PATCH = `*** Begin Patch\n*** Update File: ${ACME}/secret.ts\n@@\n-a\n+b\n*** End Patch`;

export function writeCodex(): void {
  const parent = codexId(100);
  const child = codexId(150);
  const firstTurns = [
    ...turn(codexId(110)),
    said('developer', 'never shown'),
    said('user', `# AGENTS.md instructions for ${ACME}\n\n<INSTRUCTIONS>\nBe brief.\n</INSTRUCTIONS>\n<environment_context>\n  <cwd>${ACME}</cwd>\n</environment_context>\nadd exchange rates`),
    item({ type: 'reasoning', summary: [], encrypted_content: 'enc' }),
    said('assistant', 'Reading the skill first.'),
    fn('cx-1', 'read_file', { path: '/root/.codex/skills/now/SKILL.md' }),
    fn('cx-2', 'exec_command', { cmd: 'npm test' }),
    usage(1100, 1000, 400, 100),
    // The running total did not move: a repeat, not a second call.
    usage(1100, 1000, 400, 100),
    out('cx-1', '# now'),
    out('cx-2', exec(1, 'sh: vitest: command not found')),
    custom('cx-3', 'exec', 'const r = await tools.mcp__team_docs__search({ q: "rates" });\ntext(r);'),
    event({ type: 'item_completed', item: { type: 'McpToolCall', id: 'exec-1', server: 'team.docs', tool: 'search', arguments: { q: 'rates' }, status: 'completed' } }),
    customOut('cx-3', [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text: 'found' }]),
    custom('cx-4', 'apply_patch', PATCH),
    customOut('cx-4', 'Exit code: 0\nWall time: 0.1 seconds\nOutput:\nSuccess.'),
    custom('cx-5', 'apply_patch', REJECTED_PATCH),
    customOut('cx-5', 'patch rejected by user'),
    usage(2400, 1200, 1000, 100),
  ];
  const at = clock('2026-07-08T10:00:00.000Z');
  rollout('08', parent, at, [
    meta({ id: parent, git: { branch: 'rates' } }),
    ...firstTurns,
    ...turn(codexId(120), { service_tier: 'priority' }),
    fn('cx-6', 'spawn_agent', { agent_type: 'explorer', message: 'Map the caves.\nThen report.' }),
    out('cx-6', JSON.stringify({ agent_id: child })),
    usage(3500, 1000, 900, 100),
    { type: 'compacted', payload: { message: 'Rates were added.' } },
    said('assistant', 'Rates are in.'),
    usage(3900, 300, 0, 100),
  ]);

  rollout('08', child, clock('2026-07-08T10:01:00.000Z'), [
    meta({ id: child, thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_role: 'explorer' } } } }),
    { type: 'turn_context', payload: { model: 'gpt-5.4-mini' } },
    said('user', 'Map the caves.\nThen report.'),
    fn('cy-1', 'exec_command', { cmd: 'ls' }),
    out('cy-1', exec(0, 'cave.md')),
    said('assistant', 'One cave.'),
    usage(600, 500, 100, 100),
  ]);

  rollout('08', codexId(160), clock('2026-07-08T10:02:00.000Z'), [
    meta({ id: codexId(160), thread_source: 'subagent', parent_thread_id: parent, source: { subagent: { other: 'guardian' } } }),
    ...turn(codexId(161), { model: 'codex-auto-review' }),
    said('user', 'Review this command for approval.'),
    said('assistant', 'Approved.'),
    usage(700, 600, 200, 100),
  ]);

  rollout('09', codexId(200), clock('2026-07-09T10:00:00.000Z'), [
    meta({ id: codexId(200), forked_from_id: parent }),
    meta({ id: parent }),
    ...firstTurns,
    ...turn(codexId(210)),
    said('user', 'use live rates instead'),
    fn('cz-1', 'exec_command', { cmd: 'curl rates.test' }),
    usage(5400, 2800, 2000, 200),
    out('cz-1', 'exec command rejected by user'),
    said('assistant', 'Stopped.'),
    usage(5600, 180, 100, 20),
  ]);

  rollout('10', 'codex-no-model', clock('2026-07-10T10:00:00.000Z'), [
    { type: 'session_meta', payload: { id: 'codex-no-model', cwd: BETA } },
    said('user', 'which model are you'),
    fn('cn-1', 'exec_command', { cmd: 'rm -rf build' }),
    out('cn-1', 'This action was rejected due to unacceptable risk.\nReason: deletes files.'),
    said('assistant', 'No turn context names one.'),
    event({ type: 'token_count', info: { last_token_usage: { input_tokens: 50, output_tokens: 5 } } }),
  ]);

  putLines(namesFile(envDir('CODEX_SESSIONS_DIR')), [
    nameLine(parent, 'Rates'),
    nameLine(parent, 'Exchange rates in the app'),
    nameLine(child, 'A map of the caves'),
    nameLine(codexId(160), 'Guardian review'),
    // Cut from the first message, so it is no title.
    nameLine('codex-no-model', 'which model are'),
  ]);
}
