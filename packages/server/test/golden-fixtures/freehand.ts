import { FREEHAND_T0, modelCall, writeFreehandSession } from '../freehand-fixture.js';
import { ACME, clock, envDir } from './shared.js';

type Row = Record<string, unknown>;

const START = Date.parse('2026-07-22T10:00:00.000Z') / 1000;
const shift = START - FREEHAND_T0;

const PARENT = '20260722-100000-main01';
const FORK = '20260722-120000-fork01';

export function writeFreehand(): void {
  const root = envDir('FREEHAND_SESSIONS_DIR');
  const rec = (sec: number, turn: number, kind: string, extra: Row = {}): Row => ({ ts: START + sec, turn, kind, ...extra });
  const model = (sec: number, request: number, extra: Row = {}): Row => modelCall(sec + shift, request, extra);
  const bash = (sec: number, command: string, exit: number, file: string): Row[] => [
    rec(sec, 1, 'tool_call', { tool: 'bash', args: JSON.stringify({ command, timeout_s: 10 }) }),
    // A literal root: only the session id and the file name are read, and the file size must not depend on the temp dir.
    rec(sec + 0.5, 1, 'tool_result', { tool: 'bash', exit_code: exit, killed: false, duration_s: 0.5, output: `/root/.freehand/sessions/${PARENT}/log/outputs/${file}` }),
  ];

  const shared: Row[] = [
    rec(1, 0, 'user', { text: '<context>cwd</context>\nupgrade the client', images: 0 }),
    rec(2, 1, 'reasoning', { text: 'look first' }),
    model(3, 1, { input_tokens: 5000, cached_tokens: 3000, cache_write_tokens: 500, output_tokens: 200 }),
    rec(4, 1, 'assistant', { text: 'Looking.' }),
    ...bash(5, 'cat ~/.freehand/skills/now/SKILL.md', 0, 't1.txt'),
    model(7, 2),
    ...bash(8, 'poetry install', 127, 't2.txt'),
    model(10, 3, { model: 'gpt-5.4-mini' }),
    ...bash(11, "freehand mcp call team.docs search '{}' && freehand mcp call other list", 0, 't3.txt'),
    model(13, 4),
    rec(14, 1, 'tool_call', { tool: 'apply_patch', args: JSON.stringify({ patch: `*** Begin Patch\n*** Update File: ${ACME}/client.ts\n@@\n-a\n+b\n+c\n*** End Patch` }) }),
    rec(15, 1, 'tool_result', { tool: 'apply_patch', ok: true }),
  ];
  writeFreehandSession(root, PARENT, [
    ...shared,
    model(20, 5, { purpose: 'compaction', input_tokens: 60_000, cached_tokens: 50_000, output_tokens: 900 }),
    rec(21, 2, 'compaction', { tokens_before: 61_000, estimated_tokens_after: 5_000 }),
    rec(22, 2, 'transcript_edit', { when: 'mid turn', tokens_before: 9_000, tokens_after_est: 8_000 }),
    model(23, 6),
    rec(24, 2, 'tool_call', { tool: 'bash', args: JSON.stringify({ command: 'sleep 99' }) }),
    rec(26, 2, 'interrupt'),
    rec(30, 3, 'user', { text: 'go on', images: 0 }),
    model(32, 7),
    rec(33, 3, 'assistant', { text: 'Client upgraded.' }),
    rec(34, 3, 'transcript_edit', { when: 'between turns', tokens_before: 9_000, tokens_after_est: 4_000 }),
  ], {
    info: { cwd: ACME, project: ACME, title: 'Upgrade the client' },
    created: '2026-07-22T10:00:00+0000',
    outputs: { 't1.txt': '$ cat ~/.freehand/skills/now/SKILL.md\n# now\n', 't2.txt': '$ poetry install\nsh: poetry: command not found\n', 't3.txt': 'found\n' },
  });

  writeFreehandSession(root, FORK, [
    ...shared,
    rec(7200, 2, 'user', { text: 'try the beta client', images: 0 }),
    model(7203, 8),
    rec(7204, 2, 'assistant', { text: 'Beta client in.' }),
  ], { info: { cwd: ACME, project: ACME, title: 'Upgrade the client (fork)' }, created: '2026-07-22T12:00:00+0000' });

  const at = clock('2026-07-22T15:00:00.000Z');
  const sec = (s: number): number => Date.parse(at(s)) / 1000;
  writeFreehandSession(root, '20260722-150000-nomodel', [
    { ts: sec(1), turn: 0, kind: 'user', text: 'which model', images: 0 },
    { ts: sec(2), turn: 1, kind: 'model_call', input_tokens: 10, output_tokens: 1 },
    { ts: sec(3), turn: 1, kind: 'assistant', text: 'Nobody recorded it.' },
  ], { info: { cwd: ACME, project: ACME }, created: at(0) });
}
