import { join } from 'node:path';
import { ACME, clock, envDir, PNG_BASE64, put, putLines, type Clock } from './shared.js';

type Row = Record<string, unknown>;

const text = (t: string): Row => ({ type: 'text', text: t });
const user = (prompt_index: number, ...content: Row[]): Row => ({ type: 'user', prompt_index, content });
const call = (id: string, name: string, args: Row): Row => ({ id, name, arguments: JSON.stringify(args) });
const result = (tool_call_id: string, content: string): Row => ({ type: 'tool_result', tool_call_id, content });
const update = (at: Clock, sec: number, body: Row): Row => ({
  method: 'session/update', params: { update: body, _meta: { agentTimestampMs: Date.parse(at(sec)) } },
});

function session(id: string, at: Clock, summary: Row, chat: Row[], updates: Row[]): string {
  const dir = join(envDir('GROK_SESSIONS_DIR'), encodeURIComponent(ACME), id);
  put(join(dir, 'summary.json'), { info: { id, cwd: ACME }, created_at: at(0), updated_at: at(90), current_model_id: 'grok-4.5', ...summary });
  putLines(join(dir, 'chat_history.jsonl'), chat);
  if (updates.length > 0) putLines(join(dir, 'updates.jsonl'), updates);
  return dir;
}

export function writeGrok(): void {
  const at = clock('2026-07-20T18:00:00.000Z');
  const dir = session('grok-main', at, { generated_title: 'Rename the module' }, [
    { type: 'user', content: [text('<user_info>injected context</user_info>')] },
    user(0, text('<user_query>\nrename the module\n</user_query>'), { type: 'image', url: `data:image/png;base64,${PNG_BASE64}` }),
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'rename, then build' }], encrypted_content: 'enc' },
    { type: 'assistant', content: 'Renaming.', model_id: 'grok-4.5', tool_calls: [
      call('g1', 'write', { file_path: `${ACME}/module.ts`, content: 'a\nb\nc' }),
      call('g2', 'search_replace', { file_path: `${ACME}/app.ts`, old_string: 'old', new_string: 'new' }),
      call('g3', 'run_terminal_command', { command: 'npm run build' }),
      call('g4', 'skill', { skill: 'now' }),
      call('g5', 'use_tool', { tool_name: 'docs__search', tool_input: { q: 'module' } }),
    ] },
    result('g1', 'ok'), result('g2', 'ok'),
    // A failure the format cannot mark as one.
    result('g3', 'sh: tsc: command not found'), result('g4', 'skill loaded'), result('g5', 'found'),
    { type: 'assistant', content: '', model_id: 'grok-4.5', tool_calls: [call('g6', 'spawn_subagent', { description: 'Map the caves', prompt: 'Map the caves.' })] },
    result('g6', 'subagent_id: grok-child\nstatus: started'),
    { type: 'assistant', content: 'Renamed.', model_id: 'grok-4.5' },
    user(1, text('<user_query>\nthanks\n</user_query>')),
    { type: 'assistant', content: 'Any time.' },
  ], [
    update(at, 1, { sessionUpdate: 'user_message_chunk', _meta: { promptIndex: 0 } }),
    update(at, 5, { sessionUpdate: 'tool_call', toolCallId: 'g1' }),
    update(at, 15, {
      sessionUpdate: 'tool_call_update', toolCallId: 'g5', status: 'completed',
      rawOutput: { type: 'MCP', tool_name: 'search', server_name: 'docs', output: { OkayOutput: 'found' } },
    }),
    update(at, 20, { sessionUpdate: 'tool_call', toolCallId: 'g6' }),
    update(at, 45, { sessionUpdate: 'turn_completed', usage: { inputTokens: 9000, cachedReadTokens: 6000, outputTokens: 500 } }),
    update(at, 60, { sessionUpdate: 'user_message_chunk', _meta: { promptIndex: 1 } }),
    update(at, 65, { sessionUpdate: 'turn_completed', usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 5 } }),
  ]);
  put(join(dir, 'subagents', 'grok-child', 'meta.json'), {
    subagent_id: 'grok-child', parent_session_id: 'grok-main', child_session_id: 'grok-child', subagent_type: 'scout', description: 'Map the caves', prompt: 'Map the caves.',
  });

  // No updates file: the summary's times and no usage.
  session('grok-child', clock('2026-07-20T18:00:21.000Z'), { session_kind: 'subagent' }, [
    user(0, text('<user_query>\nMap the caves.\n</user_query>')),
    { type: 'assistant', content: 'One cave.', model_id: 'grok-4.5-fast' },
  ], []);
}
