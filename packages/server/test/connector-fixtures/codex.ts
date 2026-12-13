import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { at, jsonl } from '../helpers.js';
import { AGENT, MCP_SERVER, MCP_TOOL, SKILL, sourceDir, type SignalFixtures } from './shared.js';

/** One rollout file of these records, dated 2026-08-01. */
export async function rollout(name: string, rows: unknown[]): Promise<CanonicalRow[]> {
  const dir = join(sourceDir('CODEX_SESSIONS_DIR'), '2026', '08', '01');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-08-01T09-00-00-${name}.jsonl`);
  writeFileSync(file, jsonl(rows));
  const { parseRollout, toCanonicalRows } = await import('../../src/connectors/codex/normalize.js');
  return toCanonicalRows(parseRollout(file)!, file);
}

export const codexFixtures: SignalFixtures = {
  /** A shell call whose exec envelope reports a non-zero exit. */
  toolError: () =>
    rollout('019f8888-aaaa-7bbb-8ccc-000000000001', [
      { type: 'session_meta', timestamp: at(0), payload: { id: 'codex-fail-1', cwd: '/tmp/errproj' } },
      { type: 'turn_context', timestamp: at(1), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'build it' }] } },
      { type: 'response_item', timestamp: at(3), payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm run build"}', call_id: 'c1' } },
      { type: 'response_item', timestamp: at(4), payload: { type: 'function_call_output', call_id: 'c1', output: 'Chunk ID: a1\nWall time: 0.2 seconds\nProcess exited with code 1\nOutput:\nsh: vitest: command not found' } },
    ]),

  /** A skill arrives as a `$mention` in the prompt, then the model reads its SKILL.md. */
  skillLoad: () =>
    rollout('019f9999-aaaa-7bbb-8ccc-000000000001', [
      { type: 'session_meta', timestamp: at(0), payload: { id: 'codex-skill-1', cwd: '/tmp/skillproj' } },
      { type: 'turn_context', timestamp: at(1), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `$${SKILL} what time is it` }] } },
      { type: 'response_item', timestamp: at(3), payload: { type: 'function_call', name: 'read_file', arguments: `{"path":"/root/.codex/skills/${SKILL}/SKILL.md"}`, call_id: 'c1' } },
      { type: 'response_item', timestamp: at(4), payload: { type: 'function_call_output', call_id: 'c1', output: '# now' } },
    ]),
  skillLoadShape: 'file-read',

  /** `spawn_agent` → `Task`, its `agent_type` argument the subagent_type. */
  subagentSpawn: () =>
    rollout('019f9999-aaaa-7bbb-8ccc-000000000011', [
      { type: 'session_meta', timestamp: at(0), payload: { id: 'codex-sub-1', cwd: '/tmp/subproj' } },
      { type: 'turn_context', timestamp: at(1), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'map the caves' }] } },
      { type: 'response_item', timestamp: at(3), payload: { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: AGENT, message: 'Map the caves.' }), call_id: 'c1' } },
      { type: 'response_item', timestamp: at(4), payload: { type: 'function_call_output', call_id: 'c1', output: '{"agent_id":"019f9999-aaaa-7bbb-8ccc-0000000000ff"}' } },
    ]),

  /** An `exec` script calls the tool; the `McpToolCall` item between call and output names the server. */
  mcpCall: () =>
    rollout('019f9999-aaaa-7bbb-8ccc-000000000021', [
      { type: 'session_meta', timestamp: at(0), payload: { id: 'codex-mcp-1', cwd: '/tmp/mcpproj' } },
      { type: 'turn_context', timestamp: at(1), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'search the docs' }] } },
      { type: 'response_item', timestamp: at(3), payload: { type: 'custom_tool_call', status: 'completed', call_id: 'c1', name: 'exec', input: `const r = await tools.mcp__team_docs__${MCP_TOOL}({ q: "x" });\ntext(r);` } },
      { type: 'event_msg', timestamp: at(4), payload: { type: 'item_completed', item: { type: 'McpToolCall', id: 'exec-1', server: MCP_SERVER, tool: MCP_TOOL, arguments: { q: 'x' }, status: 'completed' } } },
      { type: 'response_item', timestamp: at(5), payload: { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text: 'found' }] } },
    ]),
};
