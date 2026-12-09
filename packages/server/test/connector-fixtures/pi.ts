import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonicalRow } from '../../src/connectors/canonical.js';
import { at, jsonl } from '../helpers.js';
import { AGENT, SKILL, sourceDir, type SignalFixtures } from './shared.js';

/** One session file of these records under the `project` dir. */
async function session(project: string, name: string, rows: unknown[]): Promise<CanonicalRow[]> {
  const dir = join(sourceDir('PI_SESSIONS_DIR'), project);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `2026-08-01T09-00-00-000Z_${name}.jsonl`);
  writeFileSync(file, jsonl(rows));
  const { parsePiSession, toCanonicalRows } = await import('../../src/connectors/pi/normalize.js');
  return toCanonicalRows(parsePiSession(file)!, file);
}

/** One pi session whose single assistant turn makes `subagent` call(s) with these arguments. */
export const piSubagentSession = (name: string, calls: Record<string, unknown>[]): Promise<CanonicalRow[]> =>
  session('--tmp-subproj--', name, [
    { type: 'session', version: 3, id: name, timestamp: at(0), cwd: '/tmp/subproj' },
    { type: 'message', id: 'u1', parentId: null, timestamp: at(1), message: { role: 'user', content: [{ type: 'text', text: 'map the caves' }] } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: at(2), message: {
      role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
      content: calls.map((args, i) => ({ type: 'toolCall', id: `call_${i}|fc_${i}`, name: 'subagent', arguments: args })),
    } },
  ]);

export const piFixtures: SignalFixtures = {
  /** A `toolResult` record flagged `isError`. */
  toolError: () =>
    session('--tmp-errproj--', '019f8888-aaaa-7bbb-8ccc-000000000002', [
      { type: 'session', version: 3, id: 'pi-fail-1', timestamp: at(0), cwd: '/tmp/errproj' },
      { type: 'message', id: 'u1', parentId: null, timestamp: at(1), message: { role: 'user', content: [{ type: 'text', text: 'build it' }] } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: at(2), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'toolCall', id: 'call_X|fc_x', name: 'bash', arguments: { command: 'npm run build' } }],
      } },
      { type: 'message', id: 'tr1', parentId: 'a1', timestamp: at(3), message: { role: 'toolResult', toolCallId: 'call_X|fc_x', toolName: 'bash', isError: true, content: [{ type: 'text', text: 'sh: vitest: command not found' }] } },
    ]),

  /** Loads a skill by reading its SKILL.md — an ordinary `read` call names it. */
  skillLoad: () =>
    session('--tmp-skillproj--', '019f9999-aaaa-7bbb-8ccc-000000000002', [
      { type: 'session', version: 3, id: 'pi-skill-1', timestamp: at(0), cwd: '/tmp/skillproj' },
      { type: 'message', id: 'u1', parentId: null, timestamp: at(1), message: { role: 'user', content: [{ type: 'text', text: 'what time is it' }] } },
      { type: 'message', id: 'a1', parentId: 'u1', timestamp: at(2), message: {
        role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex',
        content: [{ type: 'toolCall', id: 'call_S|fc_s', name: 'read', arguments: { path: `/root/.pi/agent/skills/${SKILL}/SKILL.md` } }],
      } },
      { type: 'message', id: 'tr1', parentId: 'a1', timestamp: at(3), message: { role: 'toolResult', toolCallId: 'call_S|fc_s', toolName: 'read', isError: false, content: [{ type: 'text', text: '# now' }] } },
    ]),
  skillLoadShape: 'file-read',

  /** The single `{agent, task}` form of its `subagent` tool → `Task`. */
  subagentSpawn: () => piSubagentSession('pi-sub-1', [{ agent: AGENT, task: 'Map the caves.' }]),
};
