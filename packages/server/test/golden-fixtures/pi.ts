import { join } from 'node:path';
import { ACME, clock, envDir, PNG_BASE64, putLines, type Clock } from './shared.js';

type Row = Record<string, unknown>;

const session = (id: string, at: Clock): Row => ({ type: 'session', version: 3, id, timestamp: at(0), cwd: ACME });
const message = (at: Clock, sec: number, body: Row): Row => ({ type: 'message', id: `m${sec}`, parentId: null, timestamp: at(sec), message: body });
const user = (text: string): Row => ({ role: 'user', content: [{ type: 'text', text }] });
const call = (id: string, name: string, args: Row): Row => ({ type: 'toolCall', id, name, arguments: args });
const assistant = (content: Row[], [input, output, cacheRead, cacheWrite]: number[], extra: Row = {}): Row => ({
  role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex', content,
  usage: { input, output, cacheRead, cacheWrite, totalTokens: input! + output! + cacheRead! + cacheWrite! }, ...extra,
});
const result = (toolCallId: string, toolName: string, text: string, extra: Row = {}): Row => ({
  role: 'toolResult', toolCallId, toolName, isError: false, content: [{ type: 'text', text }], ...extra,
});

export function writePi(): void {
  const dir = join(envDir('PI_SESSIONS_DIR'), '--golden-acme--');
  const base = join(dir, '2026-07-10T11-00-00-000Z_pi-main');
  const at = clock('2026-07-10T11:00:00.000Z');
  putLines(`${base}.jsonl`, [
    session('pi-main', at),
    { type: 'model_change', id: 'x', timestamp: at(0), provider: 'other', modelId: 'ignored' },
    message(at, 1, user('tune the parser')),
    message(at, 3, assistant([
      { type: 'thinking', thinking: 'read the skill, then try a build', thinkingSignature: 'opaque' },
      { type: 'text', text: 'Trying a build.' },
      call('p1', 'read', { path: '/root/.pi/agent/skills/now/SKILL.md' }),
      call('p2', 'bash', { command: 'npm run build' }),
    ], [700, 60, 300, 40])),
    message(at, 5, result('p1', 'read', '# now')),
    message(at, 6, result('p2', 'bash', 'sh: tsc: command not found', { isError: true })),
    message(at, 8, assistant([
      call('p3', 'edit', { path: `${ACME}/parser.ts`, edits: [{ oldText: 'x', newText: 'y\nz' }] }),
      call('p4', 'write', { path: `${ACME}/notes.md`, content: 'note\n' }),
    ], [100, 80, 1000, 0])),
    message(at, 9, result('p3', 'edit', 'ok')),
    message(at, 10, result('p4', 'write', 'ok')),
    message(at, 12, assistant([
      call('p5', 'subagent', { agent: 'scout', task: 'Map the caves.\nThen report.' }),
      call('p6', 'subagent', { tasks: [{ agent: 'left', task: 'a' }, { agent: 'right', task: 'b' }] }),
      call('p7', 'subagent', { chain: [{ agent: 'first', task: 'a' }, { agent: 'has,comma', task: 'b' }] }),
      call('p8', 'subagent', { action: 'list' }),
    ], [120, 90, 1100, 0])),
    message(at, 40, result('p5', 'subagent', 'One cave.', { details: { runId: 'run-a', results: [{ agent: 'scout', task: 'Map the caves.' }] } })),
    message(at, 41, result('p6', 'subagent', 'both done')),
    { type: 'compaction', id: 'c1', timestamp: at(50), summary: 'Parser tuned.', tokensBefore: 42_000 },
    message(at, 55, { role: 'user', content: [{ type: 'text', text: 'and this picture?' }, { type: 'image', data: PNG_BASE64, mimeType: 'image/png' }] }),
    // Local runtime: the provider rate wins over the model rate.
    message(at, 58, assistant([{ type: 'text', text: 'A pixel.' }], [900, 10, 0, 0], { provider: 'ollama' })),
  ]);

  const run = join(base, 'run-a', 'run-0');
  const childAt = clock('2026-07-10T11:00:13.000Z');
  putLines(join(run, 'session.jsonl'), [
    session('pi-child', childAt),
    message(childAt, 1, user('Map the caves.\nThen report.')),
    message(childAt, 2, assistant([call('q1', 'subagent', { agent: 'digger', task: 'Dig.' })], [200, 20, 0, 0])),
    message(childAt, 9, result('q1', 'subagent', 'Dug.', { details: { runId: 'run-b', results: [{ agent: 'digger', task: 'Dig.' }] } })),
    message(childAt, 11, assistant([{ type: 'text', text: 'One cave.' }], [50, 10, 200, 0])),
  ]);
  const nestedAt = clock('2026-07-10T11:00:16.000Z');
  putLines(join(run, 'session', 'run-b', 'run-0', 'session.jsonl'), [
    session('pi-grandchild', nestedAt),
    message(nestedAt, 1, user('Dig.')),
    message(nestedAt, 2, assistant([{ type: 'text', text: 'Dug.' }], [30, 5, 0, 0])),
  ]);
}
