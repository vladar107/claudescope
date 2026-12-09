import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { at, jsonl } from '../helpers.js';
import { AGENT, SKILL, sourceDir, type SignalFixtures } from './shared.js';

/** One session dir: its `summary.json`, optional files beside it, and `chat_history.jsonl`. */
async function session(
  id: string,
  cwd: string,
  title: string,
  history: unknown[],
  extraFiles: Record<string, unknown> = {},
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
  const file = join(dir, 'chat_history.jsonl');
  writeFileSync(file, jsonl(history));
  const { parseGrokSession, toCanonicalRows } = await import('../../src/connectors/grok/normalize.js');
  return toCanonicalRows(parseGrokSession(file)!, file);
}

export const grokFixtures: SignalFixtures = {
  /** A `tool_result` whose body is an error string — no error signal. */
  toolError: () =>
    session('grok-fail-1', '/tmp/errproj', 'Build it', [
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\nbuild it\n</user_query>' }] },
      { type: 'assistant', content: 'Building.', model_id: 'grok-4.5', tool_calls: [
        { id: 'call-g0', name: 'run_terminal_command', arguments: JSON.stringify({ command: 'npm run build' }) },
      ] },
      { type: 'tool_result', tool_call_id: 'call-g0', content: 'sh: vitest: command not found' },
    ]),

  /** Its `skill` tool → canonical `Skill`, so the name lands in the column. */
  skillLoad: () =>
    session('grok-skill-1', '/tmp/skillproj', 'Use a skill', [
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\nwhat time is it\n</user_query>' }] },
      { type: 'assistant', content: 'Checking.', model_id: 'grok-4.5', tool_calls: [
        { id: 'call-g0', name: 'skill', arguments: JSON.stringify({ skill: SKILL }) },
      ] },
      { type: 'tool_result', tool_call_id: 'call-g0', content: 'skill loaded' },
    ]),
  skillLoadShape: 'native-call',

  /** `spawn_subagent` → `Task`; the type comes from the parent's meta.json, matched by description. */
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
};
