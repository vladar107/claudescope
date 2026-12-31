import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Correction, CorrectionsResponse, SessionMeta } from '@claudescope/shared';
import { chars, githubToken } from '../../shared/test/fake-secrets.js';
import { rollout } from './connector-fixtures/codex.js';
import { at, jsonl } from './helpers.js';

const JANUARY = { from: '2026-01-01', to: '2026-01-31', timeZone: 'UTC' };
const FEBRUARY = { from: '2026-02-01', to: '2026-02-28', timeZone: 'UTC' };
const MARCH = { from: '2026-03-01', to: '2026-03-31', timeZone: 'UTC' };
const AUGUST = { from: '2026-08-01', to: '2026-08-31', timeZone: 'UTC' };
const INTERRUPT = '[Request interrupted by user]';
const TOKEN = githubToken();
// Only the wide patterns of an export know a key this short.
const SHORT_KEY = `sk-${chars(24)}`;
const INJECTED = {
  hook: 'Stop hook feedback:\nnever leave a test out',
  skill: 'Base directory for this skill: /skills/tidy\n\nnever leave a test out',
  message: 'Another Claude session sent a message:\nI said two spaces',
};
const CWD = '/tmp/corrproj';

type Row = { role: 'user' | 'assistant'; content: string | object[]; [field: string]: unknown };
const user = (content: string | object[], extra: object = {}): Row => ({ role: 'user', content, ...extra });
const says = (text: string, extra: object = {}): Row => ({ role: 'assistant', content: [{ type: 'text', text }], ...extra });
const calls = (name: string, file?: string, extra: object = {}): Row => ({
  role: 'assistant',
  content: [{ type: 'tool_use', id: `t-${name}-${file ?? ''}`, name, input: file ? { file_path: file, old_string: 'a', new_string: 'b', content: 'b' } : {} }],
  ...extra,
});
const result = (name: string, file?: string, extra: object = {}): Row =>
  user([{ type: 'tool_result', tool_use_id: `t-${name}-${file ?? ''}`, content: 'ok', ...extra }]);

function write(id: string, day: string, rows: Row[], { cwd = CWD, title = `Title ${id}` }: { cwd?: string; title?: string | null } = {}): void {
  const dir = join(process.env.CLAUDE_PROJECTS_DIR!, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const start = Date.parse(`${day}T10:00:00.000Z`);
  writeFileSync(join(dir, `${id}.jsonl`), jsonl([
    ...(title ? [{ type: 'ai-title', sessionId: id, aiTitle: title }] : []),
    ...rows.map(({ role, content, ...extra }, n) => ({
      type: role, uuid: `${id}-${n}`, parentUuid: n ? `${id}-${n - 1}` : null, sessionId: id, cwd, isSidechain: false,
      timestamp: new Date(start + n * 1000).toISOString(),
      message: { role, content, ...(role === 'assistant' ? { id: `m-${id}-${n}`, model: 'claude-opus-4-8', usage: { input_tokens: 10, output_tokens: 5 } } : {}) },
      ...extra,
    })),
  ]));
}

function writeJanuary(): void {
  const day = '2026-01-10';
  write('plain', day, [user('go'), says('All of it is done.'), user('no, use tabs'), says('Shall I push it now?'), user('no, wait for the review')]);
  write('objection', day, [user('go'), says('Shall I push it now?'), user('I said wait for the review')]);
  write('link', day, [user('go'), says('Opened https://example.test/list?page=2 and it loads.'), user('no, the other page')]);
  write('asked', day, [
    user('go'), calls('AskUserQuestion'), result('AskUserQuestion'), user('no, the second one'),
    calls('AskUserQuestion'), result('AskUserQuestion'), user('I said the second one'),
    calls('AskUserQuestion'), result('AskUserQuestion'), says('I took the first one.'), user('no, the third one'),
  ]);
  write('asked-before', day, [user('go'), says('Shall I push it now?'), user('yes'), calls('Bash'), result('Bash'), user('no, to the other remote')]);
  write('first', day, [user('no, not like this'), user('I said two spaces'), says('ok')]);
  write('sidechain', day, [
    user('go'), says('ok'), user('I said two spaces', { isSidechain: true }), calls('Grep', undefined, { isSidechain: true }), user('thanks'),
  ]);
  for (const [name, text] of Object.entries(INJECTED)) {
    write(`injected-${name}`, day, [user('go'), calls('Edit', '/repo/a.ts'), result('Edit', '/repo/a.ts'), user(text), says('Changed it.'), user('you missed one')]);
  }
  write('slash', day, [
    user('go'), calls('Edit', '/repo/a.ts'), result('Edit', '/repo/a.ts'),
    user('<command-message>audit</command-message>\n<command-name>/audit</command-name>'), user('Do not change any files.'),
    says('Found nothing.'), user('Do not change any files.'),
  ]);
  write('builtin', day, [user('go'), says('ok'), user('<command-name>/clear</command-name>\n<command-message>clear</command-message>'), user('Do not change any files.')]);

  const forkedFrom = (n: number): object => ({ forkedFrom: { sessionId: 'plain', messageUuid: `plain-${n}` } });
  write('fork-copy', '2026-01-11', [
    user('go', forkedFrom(0)), says('All of it is done.', forkedFrom(1)), user('no, use tabs', forkedFrom(2)), says('Done.'), user('thanks'),
  ]);
  write('fork-turn', '2026-01-11', [
    user('go', forkedFrom(0)), calls('Write', '/repo/forked.ts', forkedFrom(1)), user('I said two spaces'),
  ]);
  const repeated = (n: number): object => ({ uuid: `resumed-${n}` });
  for (const id of ['resumed-1', 'resumed-2']) {
    write(id, '2026-01-12', [user('go', repeated(0)), says('Done.', repeated(1)), user('you forgot the resumed part', repeated(2))]);
  }

  write('edited', day, [
    user('go'), calls('Read', '/repo/other.ts'), result('Read', '/repo/other.ts'), calls('Edit', '/repo/a.ts'), result('Edit', '/repo/a.ts'),
    says('Changed it.'), user(INTERRUPT), user('<command-name>/model</command-name>'), user("that's wrong"),
  ]);
  write('refused', day, [
    user('go'), calls('Write', '/repo/refused.ts'), result('Write', '/repo/refused.ts', { is_error: true, content: 'The tool use was rejected.' }), user('no, in the other folder'),
  ]);
  write('ran', day, [user('go'), calls('Edit', '/repo/a.ts'), result('Edit', '/repo/a.ts'), calls('Bash'), result('Bash'), user('why did you run it?')]);
  write('talked', day, [user('go'), calls('Edit', '/repo/a.ts'), result('Edit', '/repo/a.ts'), user('looks fine'), says('Next is the parser.'), user('you missed the tests')]);

  write('exact', day, [user('go'), says('ok'), user('I said '.padEnd(500, 'x'))]);
  write('long', day, [user('go'), says(`HEAD ${'y'.repeat(300)} the end of it`), user(`${'I said '.padEnd(500, 'x')}TAIL`)]);
  for (const [id, key] of [['secret', TOKEN], ['short-secret', SHORT_KEY]] as const) {
    write(id, day, [
      user('go'), says(`I set ${key}${' z'.repeat(142)}`), user(`${'I said use the key '.padEnd(485, 'x ')}${key} please`),
    ], { title: `Rotate ${key}` });
  }
  write('home', day, [
    user('go'), calls('Edit', '/Users/testuser/app/a.ts'), result('Edit', '/Users/testuser/app/a.ts'), says('See /Users/testuser/app/a.ts for it.'),
    user('I said keep /home/testuser/app/b.ts'),
  ], { title: 'Move /Users/testuser/app' });
}

function writePi(): void {
  const dir = join(process.env.PI_SESSIONS_DIR!, '--tmp-corrproj--');
  mkdirSync(dir, { recursive: true });
  const message = (n: number, body: object): object => ({ type: 'message', id: `pi-${n}`, parentId: n ? `pi-${n - 1}` : null, timestamp: at(n + 1), message: body });
  const edit = (path: string): object => ({ type: 'toolCall', id: `call_edit_${path}`, name: 'edit', arguments: { path, edits: [{ oldText: 'a', newText: 'b' }] } });
  const create = (path: string): object => ({ type: 'toolCall', id: `call_write_${path}`, name: 'write', arguments: { path, content: 'b' } });
  const answers: [turn: string, ...content: object[]][] = [
    ['you missed both files', edit('/repo/z.ts'), edit('/repo/b.ts')],
    ['you missed the new file', edit('/repo/z.ts'), create('/repo/c.ts')],
    ['you missed the one file', create('/repo/c.ts'), edit('/repo/z.ts')],
  ];
  writeFileSync(join(dir, '2026-08-01T09-00-00-000Z_pi-corr.jsonl'), jsonl([
    { type: 'session', version: 3, id: 'pi-corr', timestamp: at(0), cwd: CWD },
    message(0, { role: 'user', content: [{ type: 'text', text: 'rename it' }] }),
    ...answers.flatMap(([text, ...content], n) => [
      message(2 * n + 1, { role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai-codex', content }),
      message(2 * n + 2, { role: 'user', content: [{ type: 'text', text }] }),
    ]),
  ]));
}

async function writeCodex(): Promise<void> {
  const item = (n: number, payload: object): object => ({ type: 'response_item', timestamp: at(n), payload });
  const message = (n: number, role: string, type: string, text: string): object => item(n, { type: 'message', role, content: [{ type, text }] });
  await rollout('019f9999-aaaa-7bbb-8ccc-0000000000c1', [
    { type: 'session_meta', timestamp: at(0), payload: { id: 'codex-corr', cwd: CWD } },
    { type: 'turn_context', timestamp: at(1), payload: { model: 'gpt-5.4' } },
    message(2, 'user', 'input_text', 'build it'),
    item(3, { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm run build"}', call_id: 'c1' }),
    item(4, { type: 'function_call_output', call_id: 'c1', output: 'done' }),
    message(5, 'assistant', 'output_text', 'Shall I test it?'),
    message(6, 'user', 'input_text', 'no, only the build'),
    message(7, 'assistant', 'output_text', 'Built it.'),
    message(8, 'user', 'input_text', 'not what I asked for'),
    item(9, { type: 'function_call', name: 'request_user_input', arguments: '{"questions":[]}', call_id: 'c2' }),
    item(10, { type: 'function_call_output', call_id: 'c2', output: '{}' }),
    message(11, 'user', 'input_text', 'no, the third one'),
  ]);
}

let app: FastifyInstance;
let base = '';
let january: CorrectionsResponse;

async function corrections(params: Record<string, string>): Promise<CorrectionsResponse> {
  const res = await app.inject({ method: 'GET', url: `/api/analytics/corrections?${new URLSearchParams(params)}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as CorrectionsResponse;
}
const listed = (r: CorrectionsResponse): Correction[] => r.groups.flatMap((g) => g.corrections);
const found = (sessionId: string): Correction[] => listed(january).filter((c) => c.sessionId === sessionId);
const only = (sessionId: string): Correction => {
  expect(found(sessionId), sessionId).toHaveLength(1);
  return found(sessionId)[0]!;
};

beforeAll(async () => {
  writeJanuary();
  write('feb-1', '2026-02-03', [user('go'), says('a'), user('I said one'), calls('Bash'), result('Bash'), user('I said two')]);
  write('feb-2', '2026-02-05', [user('go'), calls('Bash'), result('Bash'), user('I said three')], { cwd: '/tmp/corrother' });
  write('bulk', '2026-03-02', [user('go'), ...Array.from({ length: 205 }, (_, n) => [says('ok'), user(`I said ${n}`)]).flat()]);
  writePi();
  await writeCodex();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  base = await app.listen({ port: 0, host: '127.0.0.1' });
  january = await corrections({ agent: 'claude-code', ...JANUARY });
});

afterAll(async () => {
  await app?.close();
  await (await import('../src/db/duckdb.js')).closeConnection();
});

describe('which turns count', () => {
  it('counts a refusal only when it answers no question, and an objection always', () => {
    expect(found('plain').map((c) => c.text)).toEqual(['no, use tabs']);
    expect(only('objection').text).toBe('I said wait for the review');
  });

  it('takes a call of a question tool for a question, until the agent goes on', () => {
    expect(found('asked').map((c) => c.text)).toEqual(['no, the third one', 'I said the second one']);
  });

  it('takes no question from before the previous message', () => {
    expect(only('asked-before')).toMatchObject({ text: 'no, to the other remote', before: { tool: 'Bash' } });
  });

  it('takes the question mark of a link for no question', () => {
    expect(only('link').text).toBe('no, the other page');
  });

  it('counts no turn before the first message of the agent, and none of a subagent', () => {
    expect([found('first'), found('sidechain')]).toEqual([[], []]);
  });

  it.each(Object.keys(INJECTED))('neither counts an injected %s nor forgets the tool before it', (name) => {
    expect(only(`injected-${name}`)).toMatchObject({ text: 'you missed one', before: { tool: 'Edit', file: '/repo/a.ts', said: 'Changed it.' } });
  });

  it('tells the body of a slash command from the same words of the user', () => {
    expect(only('slash')).toMatchObject({ uuid: 'slash-6', before: { tool: 'Edit', said: 'Found nothing.' } });
    expect(only('builtin').uuid).toBe('builtin-3');
  });

  it('counts the copies of a fork and of a resumed session once', () => {
    expect(found('fork-copy')).toEqual([]);
    expect(listed(january).filter((c) => c.text === 'you forgot the resumed part')).toHaveLength(1);
    expect(january.total).toBe(listed(january).length);
  });

  it('counts the first new turn of a fork, which follows the copied messages of the agent', () => {
    expect(only('fork-turn').before).toEqual({ tool: 'Write', file: '/repo/forked.ts' });
  });
});

describe('what a correction holds', () => {
  it('names the turn and what came before, past an interrupt and a command', () => {
    expect(only('edited')).toEqual({
      sessionId: 'edited',
      uuid: 'edited-8',
      ts: '2026-01-10T10:00:08.000Z',
      title: 'Title edited',
      text: "that's wrong",
      phrase: "that's wrong",
      before: { tool: 'Edit', file: '/repo/a.ts', said: 'Changed it.' },
    });
  });

  it('names the file of an edit that the user refused', () => {
    expect(only('refused').before).toEqual({ tool: 'Write', file: '/repo/refused.ts' });
  });

  it('names no file for another tool, and no tool from before the previous message', () => {
    expect(only('ran').before).toEqual({ tool: 'Bash' });
    expect(only('talked').before).toEqual({ said: 'Next is the parser.' });
  });

  it('clips the text at its end and what the agent said at its start', () => {
    expect(only('exact').text).toHaveLength(500);
    const { text, before } = only('long');
    expect(text.startsWith('I said '.padEnd(500, 'x'))).toBe(true);
    expect(text).not.toContain('TAIL');
    expect(before.said).toMatch(/y{280} the end of it$/);
    expect(before.said).not.toContain('HEAD');
  });

  it.each([['secret', TOKEN], ['short-secret', SHORT_KEY]])('holds no credential, nor the half that a clip leaves (%s)', (id, key) => {
    const { text, title, before } = only(id);
    expect(text).toContain('I said use the key');
    expect(title).toMatch(/^Rotate «redacted/);
    for (const value of [text, title, before.said]) {
      expect(value).not.toContain(key.slice(0, 8));
      expect(value).not.toContain(key.slice(-8));
    }
  });

  it('shows a home path as ~', () => {
    expect(only('home')).toMatchObject({ title: 'Move ~/app', text: 'I said keep ~/app/b.ts', before: { said: 'See ~/app/a.ts for it.' } });
  });
});

describe('the report', () => {
  it('groups by tool, most corrections first and the newest first in each', async () => {
    const res = await corrections({ agent: 'claude-code', ...FEBRUARY });
    expect([res.sessions, res.total]).toEqual([2, 3]);
    expect(res.groups.map((g) => [g.tool, g.sessions, g.corrections.map((c) => c.text)])).toEqual([
      ['Bash', 2, ['I said three', 'I said two']],
      [undefined, 1, ['I said one']],
    ]);
  });

  it('honours project, machine and dates', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/sessions?limit=500' });
    const other = (res.json() as SessionMeta[]).find((s) => s.id === 'feb-2')!;
    const texts = async (scope: Record<string, string>): Promise<string[]> =>
      listed(await corrections({ agent: 'claude-code', ...FEBRUARY, ...scope })).map((c) => c.text).sort();
    expect(await texts({ project: other.projectId })).toEqual(['I said three']);
    expect(await texts({ from: '2026-02-04' })).toEqual(['I said three']);
    expect(await texts({ to: '2026-02-04' })).toEqual(['I said one', 'I said two']);
    expect(await texts({ machine: other.machineId! })).toHaveLength(3);
    expect(await texts({ machine: 'another-machine' })).toEqual([]);
  });

  it('lists the newest 200 and counts all', async () => {
    const res = await corrections({ agent: 'claude-code', ...MARCH });
    expect(res.total).toBe(205);
    expect(listed(res).map((c) => c.text)).toEqual(Array.from({ length: 200 }, (_, n) => `I said ${204 - n}`));
  });

  it('names only instructions and skills as targets', async () => {
    for (const agent of ['claude-code', 'pi']) {
      const { targets } = await corrections({ agent, ...JANUARY });
      expect(new Set(targets.map((t) => t.kind)), agent).toEqual(new Set(['instructions', 'skills']));
    }
  });

  it('reads the turns of Codex', async () => {
    const res = await corrections({ agent: 'codex', ...AUGUST });
    expect(listed(res).map((c) => [c.text, c.before])).toEqual([['not what I asked for', { said: 'Built it.' }]]);
  });

  it('names a file only when the last tool changed one', async () => {
    const res = await corrections({ agent: 'pi', ...AUGUST });
    expect(new Map(listed(res).map((c) => [c.text, c.before]))).toEqual(new Map([
      ['you missed both files', { tool: 'MultiEdit' }],
      ['you missed the new file', { tool: 'Write', file: '/repo/c.ts' }],
      ['you missed the one file', { tool: 'MultiEdit', file: '/repo/z.ts' }],
    ]));
  });

  it('requires a known agent', async () => {
    for (const query of ['', 'agent=nope', `agent=${encodeURIComponent("' OR 1=1 --")}`]) {
      const res = await app.inject({ method: 'GET', url: `/api/analytics/corrections?${query}` });
      expect(res.statusCode, query).toBe(400);
    }
  });
});

describe('claudescope corrections', () => {
  async function run(json: boolean): Promise<string> {
    const { queryCorrections } = await import('../src/agent/query.js');
    const { ApiClient } = await import('../src/agent/api-client.js');
    return queryCorrections(new ApiClient(base), { agent: 'claude-code', ...JANUARY, json });
  }

  it('prints the response as JSON', async () => {
    expect(JSON.parse(await run(true))).toEqual(january);
  });

  it('prints Markdown without home paths and credentials', async () => {
    const text = await run(false);
    expect(text).toContain('edited --around edited-8');
    expect(text).toContain('~/app/a.ts');
    expect(text).toContain('I said keep ~/app/b.ts');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('testuser');
  });
});
