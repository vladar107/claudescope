import { join } from 'node:path';
import { jsonl } from '../helpers.js';
import { ACME, BETA, clock, envDir, PNG_BASE64, put, putLines, type Clock } from './shared.js';

type Row = Record<string, unknown>;

interface Usage {
  in: number;
  out: number;
  read?: number;
  write?: number;
  write1h?: number;
  fast?: boolean;
}

const usageOf = (u: Usage): Row => ({
  input_tokens: u.in,
  output_tokens: u.out,
  cache_read_input_tokens: u.read ?? 0,
  cache_creation_input_tokens: u.write ?? 0,
  cache_creation: { ephemeral_5m_input_tokens: (u.write ?? 0) - (u.write1h ?? 0), ephemeral_1h_input_tokens: u.write1h ?? 0 },
  service_tier: 'standard',
  ...(u.fast ? { speed: 'fast' } : {}),
});

const text = (t: string): Row => ({ type: 'text', text: t });
const call = (id: string, name: string, input: Row): Row => ({ type: 'tool_use', id, name, input });
const result = (id: string, content: unknown, isError?: boolean): Row => ({
  type: 'tool_result', tool_use_id: id, content, ...(isError === undefined ? {} : { is_error: isError }),
});

function writer(base: Row, at: Clock) {
  let last: string | null = null;
  const push = (type: string, uuid: string, sec: number, message: Row, extra: Row = {}): Row => {
    const row = { type, uuid, parentUuid: last, timestamp: at(sec), ...base, message, ...extra };
    last = uuid;
    return row;
  };
  return {
    user: (uuid: string, sec: number, content: unknown, extra: Row = {}) =>
      push('user', uuid, sec, { role: 'user', content }, extra),
    assistant: (uuid: string, sec: number, id: string, model: string, content: Row[], usage: Usage, extra: Row = {}) =>
      push('assistant', uuid, sec, { id, role: 'assistant', model, content, usage: usageOf(usage) }, extra),
  };
}

const OPUS = 'claude-opus-4-8';
const HAIKU = 'claude-haiku-4-5-20251001';

const slug = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

function mainRows(sessionId: string, forkedFrom?: string): Row[] {
  const at = clock('2026-07-06T09:00:00.000Z');
  const w = writer(
    {
      sessionId, cwd: ACME, gitBranch: 'feat/login', isSidechain: false, entrypoint: 'cli', version: '2.1.0',
    },
    at,
  );
  const mark = (row: Row): Row =>
    forkedFrom ? { ...row, forkedFrom: { sessionId: forkedFrom, messageUuid: row.uuid } } : row;
  return [
    w.user('cc-u1', 0, [
      text('add a login form\n\nand run the tests'),
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_BASE64 } },
    ]),
    // One API call split across rows: the usage repeats and must be billed once.
    w.assistant('cc-a1', 5, 'msg-cc-1', OPUS, [{ type: 'thinking', thinking: 'plan the form first', signature: 'sig' }], { in: 100, out: 40, read: 2000, write: 900, write1h: 600 }),
    w.assistant('cc-a2', 6, 'msg-cc-1', OPUS, [text('I will read the code.'), call('cc-t1', 'Read', { file_path: `${ACME}/app.ts` }), call('cc-t2', 'Bash', { command: 'npx vitest run' })], { in: 100, out: 40, read: 2000, write: 900, write1h: 600 }),
    w.user('cc-u2', 9, [result('cc-t1', 'const app = 1;'), result('cc-t2', 'Exit code 1\nsh: vitest: command not found', true)]),
    w.assistant('cc-a3', 12, 'msg-cc-2', OPUS, [call('cc-t3', 'Skill', { skill: 'now' }), call('cc-t4', 'Skill', { skill: 'pl:review' }), call('cc-t5', 'mcp__docs__search', { q: 'login' })], { in: 10, out: 30, read: 3000, write: 120 }),
    w.user('cc-u3', 14, [result('cc-t3', 'Launching skill: now'), result('cc-t4', 'Launching skill: pl:review'), result('cc-t5', [text('found'), text('two docs')])]),
    w.assistant('cc-a4', 20, 'msg-cc-3', OPUS, [
      text('Writing the form.'),
      call('cc-t6', 'Write', { file_path: `${ACME}/login.ts`, content: 'one\ntwo\nthree\n' }),
      call('cc-t7', 'Edit', { file_path: `${ACME}/app.ts`, old_string: 'const app = 1;', new_string: 'const app = 2;\nconst login = true;' }),
      call('cc-t8', 'MultiEdit', { file_path: `${ACME}/README.md`, edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c\nd', new_string: 'e' }] }),
    ], { in: 20, out: 400, read: 3100, write: 200, fast: true }),
    w.user('cc-u4', 22, [result('cc-t6', 'File created'), result('cc-t7', 'Updated'), result('cc-t8', 'Updated')]),
  ].map(mark);
}

function mainSession(): string {
  const at = clock('2026-07-06T09:00:00.000Z');
  const id = 'cc-main';
  const w = writer({ sessionId: id, cwd: ACME, gitBranch: 'feat/login', isSidechain: false, entrypoint: 'cli', version: '2.1.0' }, at);
  const tail = [
    w.assistant('cc-a5', 30, 'msg-cc-4', OPUS, [
      call('cc-t9', 'Agent', { description: 'Explore the auth code', subagent_type: 'Explore', prompt: 'Explore the auth code and report.' }),
      call('cc-t10', 'Agent', { description: 'Two names', subagent_type: 'left,right', prompt: 'A name with a comma.' }),
      call('cc-t11', 'Skill', { skill: 'one,two' }),
    ], { in: 30, out: 60, read: 3300 }),
    w.user('cc-u5', 70, [result('cc-t9', [text('The auth code lives in auth.ts.')]), result('cc-t10', 'done'), result('cc-t11', [text('unknown skill'), { type: 'image' }, text('one,two')], true)]),
    { type: 'system', subtype: 'compact_boundary', uuid: 'cc-c1', parentUuid: null, sessionId: id, timestamp: at(80), isSidechain: false, cwd: ACME, content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 155000, postTokens: 4200 } },
    w.user('cc-u6', 81, 'This session is being continued from a previous conversation.', { isCompactSummary: true }),
    w.user('cc-u7', 90, 'now ship it'),
    w.assistant('cc-a6', 95, 'msg-cc-5', HAIKU, [text('Shipped the login form.')], { in: 5000, out: 20, read: 0, write: 0 }),
    { ...w.assistant('cc-a7', 96, 'msg-cc-6', '<synthetic>', [text('API Error: overloaded')], { in: 0, out: 0 }), isApiErrorMessage: true },
  ];
  tail[0]!.parentUuid = 'cc-u4';
  return (
    jsonl([{ type: 'summary', summary: 'not a title', leafUuid: 'x' }, ...mainRows(id), ...tail]) +
    '{"type":"user","uuid":"cc-broken","sessionId":"cc-main","mess\n' +
    jsonl([
      { type: 'ai-title', sessionId: id, aiTitle: 'First guess' },
      { type: 'ai-title', sessionId: id, aiTitle: 'Add a login form' },
      { type: 'custom-title', sessionId: id, customTitle: '  ' },
      { type: 'pr-link', sessionId: id, prNumber: 41, prRepository: 'acme/app', prUrl: 'https://github.com/acme/app/pull/41', timestamp: at(97) },
      { type: 'pr-link', sessionId: id, prNumber: 42, prRepository: 'acme/app', prUrl: 'https://github.com/acme/app/pull/42', timestamp: at(98) },
      { type: 'pr-link', sessionId: id, prNumber: 43, prRepository: 'acme/app', prUrl: 'javascript:alert(1)', timestamp: at(99) },
    ])
  );
}

function writeSubagents(dir: string): void {
  const at = clock('2026-07-06T09:00:00.000Z');
  const base = { sessionId: 'cc-main', cwd: ACME, gitBranch: 'feat/login', isSidechain: true };
  const child = writer({ ...base, agentId: 'aaa1' }, at);
  putLines(join(dir, 'agent-aaa1.jsonl'), [
    child.user('cs-u1', 31, 'Explore the auth code and report.'),
    child.assistant('cs-a1', 34, 'msg-cs-1', HAIKU, [call('cs-t1', 'Grep', { pattern: 'auth' }), call('cs-t2', 'Agent', { description: 'Read one file', subagent_type: 'reader', prompt: 'Read auth.ts.' })], { in: 800, out: 50, read: 100, write: 300 }),
    child.user('cs-u2', 50, [result('cs-t1', 'auth.ts:1'), result('cs-t2', 'It exports login().')]),
    child.assistant('cs-a2', 55, 'msg-cs-2', HAIKU, [text('The auth code lives in auth.ts.')], { in: 50, out: 25, read: 1200 }),
  ]);
  put(join(dir, 'agent-aaa1.meta.json'), { agentType: 'Explore', description: 'Explore the auth code', toolUseId: 'cc-t9' });
  const nested = writer({ ...base, cwd: `${ACME}/packages/api`, agentId: 'bbb2' }, at);
  putLines(join(dir, 'agent-bbb2.jsonl'), [
    nested.user('cn-u1', 35, 'Read auth.ts.'),
    nested.assistant('cn-a1', 40, 'msg-cn-1', HAIKU, [text('It exports login().')], { in: 300, out: 10 }),
  ]);
  put(join(dir, 'agent-bbb2.meta.json'), { agentType: 'reader', description: 'Read one file', toolUseId: 'cs-t2', parentAgentId: 'aaa1' });
}

// Every session repeats the same failure, refusal and interrupt, so each insight detector has enough to report.
function habitSession(n: number): Row[] {
  const day = String(8 + n).padStart(2, '0');
  const at = clock(`2026-07-${day}T1${n % 5}:20:00.000Z`);
  const id = `cc-habit-${n}`;
  const cwd = n % 3 === 0 ? BETA : ACME;
  const w = writer({ sessionId: id, cwd, isSidechain: false, entrypoint: n % 2 ? 'claude-desktop' : 'cli' }, at);
  const u = (s: string): string => `${id}-${s}`;
  const model = n < 6 ? OPUS : HAIKU;
  const rows = [
    w.user(u('u1'), 0, `habit question ${n}`),
    w.assistant(u('a1'), 4 + n, u('m1'), model, [call(u('t1'), 'Bash', { command: 'pnpm lint' })], { in: 30_000 + n, out: 1000 + n, read: 10_000, write: 5_000 }),
    w.user(u('u2'), 20, [result(u('t1'), `Exit code 127\n/golden/run${n}/lint.sh: line ${n}: pnpm: command not found`, true)]),
    w.assistant(u('a2'), 25, u('m2'), model, [call(u('t2'), 'Bash', { command: 'git push' })], { in: 170_000 + n, out: 2000, read: 9_000 }),
    w.user(u('u3'), 40, [
      result(
        u('t2'),
        n % 2
          ? "The user doesn't want to proceed with this tool use. The tool use was rejected."
          : 'Permission to use Bash with command git push has been denied.',
        true,
      ),
    ]),
    ...(n < 5 ? [w.user(u('u4'), 45, [text('[Request interrupted by user for tool use]')])] : []),
  ];
  // A different number for each session: the insight lists tied sessions in any order.
  for (let c = 1; n < 4 && c <= n + 2; c++) rows.push({ type: 'user', uuid: u(`c${c}`), parentUuid: null, sessionId: id, cwd, isSidechain: false, timestamp: at(60 + c), isCompactSummary: true, message: { role: 'user', content: 'Summary of the work so far.' } });
  return rows;
}

export function writeClaudeCode(): void {
  const root = envDir('CLAUDE_PROJECTS_DIR');
  const acme = join(root, slug(ACME));
  put(join(acme, 'cc-main.jsonl'), mainSession());
  writeSubagents(join(acme, 'cc-main', 'subagents'));

  const forkAt = clock('2026-07-07T15:00:00.000Z');
  const fork = writer({ sessionId: 'cc-fork', cwd: ACME, gitBranch: 'feat/login', isSidechain: false, entrypoint: 'cli' }, forkAt);
  putLines(join(acme, 'cc-fork.jsonl'), [
    ...mainRows('cc-fork', 'cc-main'),
    fork.user('cf-u1', 0, 'try it with a magic link instead'),
    fork.assistant('cf-a1', 5, 'msg-cf-1', OPUS, [call('cf-t1', 'Edit', { file_path: `${ACME}/login.ts`, old_string: 'one', new_string: 'magic' })], { in: 40, out: 70, read: 3500 }),
    fork.user('cf-u2', 7, [result('cf-t1', 'Updated')]),
  ]);

  const worktree = `${ACME}/.claude/worktrees/fix-1`;
  const night = clock('2026-07-14T23:50:00.000Z');
  const wt = writer({ sessionId: 'cc-worktree', cwd: worktree, gitBranch: 'fix-1', isSidechain: false, entrypoint: 'sdk-cli' }, night);
  putLines(join(root, slug(worktree), 'cc-worktree.jsonl'), [
    wt.user('cw-u1', 0, '<command-name>/fix</command-name>'),
    wt.user('cw-u2', 1, 'fix the flaky midnight test'),
    wt.assistant('cw-a1', 1500, 'msg-cw-1', 'claude-unknown-9', [text('Fixed after midnight.')], { in: 900, out: 90, read: 10, write: 100, write1h: 100 }),
    { type: 'custom-title', sessionId: 'cc-worktree', customTitle: 'Midnight fix' },
  ]);

  const old = writer({ sessionId: 'cc-old', cwd: BETA, isSidechain: false }, clock('2026-06-10T08:00:00.000Z'));
  putLines(join(root, slug(BETA), 'cc-old.jsonl'), [
    old.user('co-u1', 0, 'a session before the window'),
    old.assistant('co-a1', 3, 'msg-co-1', 'claude-sonnet-4-6', [text('Noted, before the window.')], { in: 10_000, out: 500 }),
  ]);

  for (let n = 0; n < 10; n++) {
    putLines(join(root, slug(n % 3 === 0 ? BETA : ACME), `cc-habit-${n}.jsonl`), habitSession(n));
  }
}

/** Sessions of a second machine, no two of the same cost: routes list tied projects in any order. */
export function writeRemoteClaudeCode(root: string): void {
  const write = (id: string, cwd: string, start: string, prompt: string, out: number): void => {
    const w = writer({ sessionId: id, cwd, isSidechain: false, entrypoint: 'cli' }, clock(start));
    putLines(join(root, slug(cwd), `${id}.jsonl`), [
      w.user(`${id}-u1`, 0, prompt),
      w.assistant(`${id}-a1`, 9, `${id}-m1`, OPUS, [text('Done on the laptop.'), call(`${id}-t1`, 'Write', { file_path: `${cwd}/remote.ts`, content: 'remote\n' })], { in: 700, out, read: 70 }),
      w.user(`${id}-u2`, 12, [result(`${id}-t1`, 'File created')]),
    ]);
  };
  write('cc-remote-only', '/home/ann/lab', '2026-07-23T11:00:00.000Z', 'only on the laptop', 70);
  write('cc-remote-home', '/home/ann/src/atlas', '2026-07-24T11:00:00.000Z', 'the same project under home', 80);
  write('cc-remote-ruled', '/srv/acme-copy', '2026-07-25T11:00:00.000Z', 'linked by a manual rule', 90);
  write('cc-habit-2', ACME, '2026-07-26T11:00:00.000Z', 'a losing copy of a local session', 70);
}
