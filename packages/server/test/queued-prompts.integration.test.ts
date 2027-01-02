import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  classifySystemTurn,
  turnText,
  type LiveSessionDetail,
  type SearchResponse,
  type SessionDetailResponse,
  type SessionPageResponse,
  type ThreadItem,
} from '@claudescope/shared';
import { jsonl, ts } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-queued-'));
process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

type Row = Record<string, unknown>;

const envelope = (sessionId: string, uuid: string, s: number): Row => ({
  sessionId, uuid, parentUuid: null, cwd: '/tmp/queued', gitBranch: 'main', version: '2.1.0', isSidechain: false, timestamp: ts(s),
});
const user = (sessionId: string, uuid: string, s: number, content: unknown, extra: Row = {}): Row => ({
  ...envelope(sessionId, uuid, s), type: 'user', message: { role: 'user', content }, ...extra,
});
const reply = (sessionId: string, uuid: string, s: number, ...content: unknown[]): Row => ({
  ...envelope(sessionId, uuid, s), type: 'assistant',
  message: { role: 'assistant', model: 'claude-opus-4-8', id: `m-${sessionId}-${uuid}`, content, usage: { input_tokens: 10, output_tokens: 5 } },
});
/** `s` is when the message was sent, and its line is where Claude received it. */
const queued = (sessionId: string, uuid: string, s: number, prompt: unknown, attachment: Row = {}): Row => ({
  ...envelope(sessionId, uuid, s), type: 'attachment',
  rendered: [{ type: 'text', text: `The user sent a new message while you were working:\n${typeof prompt === 'string' ? prompt : 'see it'}` }],
  attachment: { type: 'queued_command', prompt, source_uuid: `source-${uuid}`, commandMode: 'prompt', origin: { kind: 'human' }, timestamp: ts(s), ...attachment },
});
const text = (value: string): Row => ({ type: 'text', text: value });
const call = (id: string, name = 'Bash', input: unknown = { command: 'sleep 9' }): Row => ({ type: 'tool_use', id, name, input });
const result = (id: string, content = 'ok'): Row => ({ type: 'tool_result', tool_use_id: id, content });

const mainFile = (id: string): string => join(work, 'projects', 'enc-queued', `${id}.jsonl`);
function write(path: string, rows: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(rows));
}
function writeRun(id: string, agentId: string, rows: Row[], meta: Row): void {
  const path = join(work, 'projects', 'enc-queued', id, 'subagents', `agent-${agentId}.jsonl`);
  write(path, rows.map((r) => ({ ...r, isSidechain: true, agentId })));
  writeFileSync(path.replace(/\.jsonl$/, '.meta.json'), JSON.stringify(meta));
}

// Long enough for the rule that keeps image data out of the index.
const PNG = Buffer.from(Array.from({ length: 900 }, (_, i) => (i * 7) % 256)).toString('base64');
const SUMMARY = 'This session is being continued from a previous conversation. The user asked: "also rename the lighthouse"';
const FRAME = '[Subagent hand-back] The text below is the final report of a subagent. The report follows:';
const REPORT = `<agent-message from="r1">\n${FRAME}\n  the walrus is fixed\n</agent-message>`;
const NOTIFICATION = '<task-notification>\n<task-id>b7</task-id>\n<status>completed</status>\n<summary>Tests ended</summary>\n</task-notification>';
const CROSS = '<cross-session-message from="other">\nhello from elsewhere\n</cross-session-message>';
const META = { isMeta: true, origin: { kind: 'agent' } };

/** One turn in which the user typed twice, with the prompts as the record that `said` makes. */
const working = (id: string, said: typeof queued): Row[] => [
  user(id, 'u1', 1, 'tidy the harbour'),
  reply(id, 'a1', 2, call('t1')),
  user(id, 'u2', 20, [result('t1')]),
  said(id, 'q1', 5, 'also paint the narwhal'),
  said(id, 'q2', 6, [text('and count the puffins')]),
  reply(id, 'a2', 22, text('Both done.')),
];

function writeSessions(): void {
  write(mainFile('typed'), working('typed', queued));
  write(mainFile('between'), working('between', (id, uuid, s, content) => user(id, uuid, s, content)));

  write(mainFile('only'), [
    queued('only', 'q0', 1, NOTIFICATION, { commandMode: 'task-notification' }),
    queued('only', 'q1', 2, 'sharpen the compass needle'),
    reply('only', 'a1', 3, text('Done.')),
  ]);

  write(mainFile('compacted'), [
    user('compacted', 'u1', 1, 'start'),
    reply('compacted', 'a1', 2, call('t1')),
    user('compacted', 'u2', 9, [result('t1')]),
    queued('compacted', 'q1', 4, 'also rename the lighthouse'),
    { ...envelope('compacted', 'c1', 10), type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } },
    user('compacted', 'c2', 11, SUMMARY, { isCompactSummary: true }),
    reply('compacted', 'a2', 12, call('t2')),
    user('compacted', 'u3', 20, [result('t2')]),
    queued('compacted', 'q2', 14, 'also rename the lighthouse'),
    reply('compacted', 'a3', 21, text('Renamed.')),
  ]);

  write(mainFile('image'), [
    user('image', 'u1', 1, 'start'),
    queued('image', 'q1', 2, [text('what is on this picture'), { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]),
    reply('image', 'a1', 3, text('A pattern.')),
  ]);

  write(mainFile('automatic'), [
    user('automatic', 'u1', 1, 'start'),
    queued('automatic', 'report', 2, REPORT, META),
    queued('automatic', 'notice', 3, NOTIFICATION, { commandMode: 'task-notification', origin: { kind: 'task-notification' } }),
    queued('automatic', 'cross', 4, CROSS, META),
    queued('automatic', 'typed-cross', 5, CROSS),
    reply('automatic', 'a1', 6, text('ok')),
  ]);

  write(mainFile('senders'), [
    user('senders', 'u1', 1, 'start'),
    queued('senders', 'continuation', 2, 'Carry on with the task.', { origin: { kind: 'auto-continuation' } }),
    queued('senders', 'human', 3, 'Carry on with the task.'),
    queued('senders', 'no-origin', 4, 'Carry on with the task.', { origin: undefined }),
    reply('senders', 'a1', 5, text('ok')),
  ]);

  const { attachment: _, ...bare } = queued('malformed', 'bad-none', 2, 'x');
  const { prompt: __, ...withoutPrompt } = queued('malformed', 'x', 2, 'x').attachment as Row;
  write(mainFile('malformed'), [
    user('malformed', 'u1', 1, 'start'),
    bare,
    { ...bare, uuid: 'bad-missing', attachment: withoutPrompt },
    queued('malformed', 'bad-number', 2, 42),
    queued('malformed', 'bad-null', 2, null),
    queued('malformed', 'bad-object', 2, { text: 'x' }),
    { ...bare, uuid: 'bad-string', attachment: 'queued_command' },
    { ...bare, uuid: 'bad-null-attachment', attachment: null },
    { ...bare, uuid: 'bad-type', attachment: { type: 'todo_reminder', prompt: 'not a message', content: [] } },
    { ...user('malformed', 'u2', 3, 'a record with a field of another kind'), attachment: 'a string' },
    queued('malformed', 'q1', 4, 'still here'),
    reply('malformed', 'a1', 5, text('ok')),
  ]);

  write(mainFile('runs'), [
    user('runs', 'u1', 1, 'start'),
    reply('runs', 'a1', 2, call('spawn', 'Agent', { description: 'dig', prompt: 'dig for the amulet', run_in_background: true })),
    user('runs', 'u2', 3, [result('spawn', 'Async agent launched successfully.')]),
    reply('runs', 'a2', 4, call('t1')),
    user('runs', 'u3', 40, [result('t1')]),
    queued('runs', 'report', 32, REPORT, META),
    reply('runs', 'a3', 41, text('Good.')),
  ]);
  writeRun('runs', 'r1', [
    queued('runs', 'background', 1, 'the words of the user to the parent', { forwardedIntent: { kind: 'user' } }),
    user('runs', 'r-u1', 3, 'dig for the amulet'),
    reply('runs', 'r-a1', 5, call('r-t1')),
    user('runs', 'r-u2', 20, [result('r-t1')]),
    queued('runs', 'r-q1', 7, 'look below the pier', META),
    queued('runs', 'r-q2', 8, 'and behind the mast', META),
    reply('runs', 'r-a2', 30, call('hb', 'SubagentHandback', { message: 'the walrus is fixed' })),
    user('runs', 'r-u3', 31, [result('hb', '{"success":true,"message":"Report delivered to your caller."}')]),
  ], { agentType: 'Explore', toolUseId: 'spawn' });
}

let app: FastifyInstance;
let rows: (sql: string) => Promise<Row[]>;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  writeSessions();
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  const db = await import('../src/db/duckdb.js');
  ({ closeConnection } = db);
  rows = async (sql) => db.queryRows(await db.getConnection(), sql);
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = async <T>(url: string): Promise<T> => {
  const res = await app.inject({ method: 'GET', url });
  expect([url, res.statusCode]).toEqual([url, 200]);
  return res.json() as T;
};
const page = (id: string): Promise<SessionDetailResponse> => get(`/api/sessions/${id}`);
const said = (thread: ThreadItem[]): string[][] => thread.map((t) => [t.uuid, t.role, turnText(t)]);
const indexed = async (id: string): Promise<string[]> =>
  (await rows(`SELECT uuid FROM events WHERE session_id = '${id}' ORDER BY uuid`)).map((r) => String(r.uuid));

describe('a prompt that the user typed while Claude worked', () => {
  it('is a user turn where Claude received it, with a time that does not run back', async () => {
    const { thread } = await page('typed');
    expect(said(thread)).toEqual([
      ['u1', 'user', 'tidy the harbour'],
      ['a1', 'assistant', ''],
      ['q1', 'user', 'also paint the narwhal'],
      ['q2', 'user', 'and count the puffins'],
      ['a2', 'assistant', 'Both done.'],
    ]);
    expect(thread.map((t) => t.timestamp)).toEqual([ts(1), ts(2), ts(20), ts(20), ts(22)]);
    expect(thread.filter((t) => t.role === 'user').map(classifySystemTurn)).toEqual([null, null, null]);
  });

  it('has the row in the index that a user record with the same words has, with the time it was sent', async () => {
    const of = (id: string): Promise<Row[]> =>
      rows(`SELECT * EXCLUDE (doc_id, session_id, file_path, message_id) FROM events WHERE session_id = '${id}' ORDER BY uuid`);
    const [typed, between] = [await of('typed'), await of('between')];
    expect(typed).toEqual(between);
    expect(typed.filter((r) => String(r.uuid).startsWith('q'))).toMatchObject([
      { role: 'user', type: 'user', text_content: 'also paint the narwhal' },
      { role: 'user', type: 'user', text_content: 'and count the puffins' },
    ]);
    expect(await rows(`SELECT epoch_ms(ts)::DOUBLE AS at FROM events WHERE session_id = 'typed' AND uuid = 'q1'`)).toEqual([{ at: Date.parse(ts(5)) }]);
  });

  it('is counted in its session', async () => {
    const counts = await Promise.all(['typed', 'between'].map(async (id) => (await page(id)).meta.messageCount));
    expect(counts).toEqual([6, 6]);
  });

  it('is found by a search in the messages of the user, and only there', async () => {
    const found = async (q: string, type: string): Promise<string[]> =>
      (await get<SearchResponse>(`/api/search?q=${q}&type=${type}`)).sessions.map((s) => `${s.sessionId} ${s.messageUuid}`).sort();
    expect(await found('narwhal', 'user')).toEqual(['between q1', 'typed q1']);
    expect(await found('puffins', 'user')).toEqual(['between q2', 'typed q2']);
    expect(await found('narwhal', 'assistant')).toEqual([]);
  });

  it('names a session that has no title, and a notification before it does not', async () => {
    expect((await page('only')).meta.title).toBe('sharpen the compass needle');
  });

  it('shows once when a compaction summary repeats it, and twice when the user sent it twice', async () => {
    const { thread } = await page('compacted');
    const typed = thread.filter((t) => t.role === 'user' && t.uuid !== 'u1');
    expect(said(typed)).toEqual([
      ['q1', 'user', 'also rename the lighthouse'],
      ['c2', 'user', SUMMARY],
      ['q2', 'user', 'also rename the lighthouse'],
    ]);
    expect(typed.map((t) => classifySystemTurn(t)?.label)).toEqual([undefined, 'Compaction summary', undefined]);
    expect(await rows(`SELECT uuid FROM events WHERE session_id = 'compacted' AND text_content = 'also rename the lighthouse' ORDER BY uuid`)).toEqual([
      { uuid: 'q1' }, { uuid: 'q2' },
    ]);
  });

  it('shows its image on the page, and the index holds no data of it', async () => {
    const { thread } = await page('image');
    const prompt = thread.find((t) => t.uuid === 'q1')!;
    expect(turnText(prompt)).toBe('what is on this picture');
    expect(JSON.stringify(prompt)).toContain(PNG);

    const linked = JSON.stringify((await get<SessionDetailResponse>('/api/sessions/image?images=url')).thread);
    expect(linked).not.toContain(PNG);
    const url = /\/api\/sessions\/image\/images\/[^"]+/.exec(linked)![0];
    const served = await app.inject({ method: 'GET', url });
    expect([served.statusCode, served.headers['content-type'], served.rawPayload.toString('base64')]).toEqual([200, 'image/png', PNG]);

    expect(await rows(`SELECT text_content FROM events WHERE uuid = 'q1' AND session_id = 'image'`)).toEqual([{ text_content: 'what is on this picture' }]);
    const { claudeCodeConnector } = await import('../src/connectors/claude-code/claude-code.js');
    const read = await rows(`SELECT message::VARCHAR AS message FROM (${claudeCodeConnector.transcriptSql!(mainFile('image'))}) WHERE uuid = 'q1'`);
    expect(read).toHaveLength(1);
    expect(read[0]!.message).toContain('"image/png"');
    expect(read[0]!.message).not.toContain(PNG.slice(0, 50));
  });
});

describe('a queued message that the user did not type', () => {
  it('names its sender, but the same words typed by the user stay the user\'s', async () => {
    const { thread } = await page('automatic');
    expect(thread.slice(1, -1).map((t) => [t.uuid, classifySystemTurn(t)?.label])).toEqual([
      ['report', 'Message from a subagent'],
      ['notice', 'Task notification'],
      ['cross', 'Message from another session'],
      ['typed-cross', undefined],
    ]);
    expect(classifySystemTurn(thread[1]!)!.report).toEqual({ from: 'r1', text: 'the walrus is fixed', isHandBack: true });
  });

  it('is marked as automatic when only its origin tells that no human sent it', async () => {
    const { thread } = await page('senders');
    expect(thread.slice(1, -1).map((t) => [t.uuid, t.role, t.isMeta])).toEqual([
      ['continuation', 'user', true], ['human', 'user', undefined], ['no-origin', 'user', undefined],
    ]);
  });

  it('lists the report of a subagent once in Live', async () => {
    const { messages } = await get<LiveSessionDetail>('/api/live/runs');
    expect(messages.filter((m) => m.kind === 'result')).toEqual([
      expect.objectContaining({ from: 'r1', to: 'main', text: 'the walrus is fixed', anchorUuid: 'report' }),
    ]);
  });
});

describe('a queued message to a subagent', () => {
  it('keeps its place among the events of the run, and the background for the run is no message', async () => {
    const [run] = (await page('runs')).subagents;
    expect(run!.thread.map((t) => [t.uuid, t.timestamp])).toEqual([
      ['r-u1', ts(3)], ['r-a1', ts(5)], ['r-q1', ts(20)], ['r-q2', ts(20)], ['r-a2', ts(30)],
    ]);
    expect(run!.description).toBe('dig for the amulet');
    expect(await indexed('runs')).toEqual(['a1', 'a2', 'a3', 'r-a1', 'r-a2', 'r-q1', 'r-q2', 'r-u1', 'r-u2', 'r-u3', 'report', 'u1', 'u2', 'u3']);
    expect((await get<SearchResponse>('/api/search?q=parent')).sessions).toEqual([]);
  });

  it('gives the same summary of the run, which is made from the index and the start of its file', async () => {
    const { thread, ...run } = (await page('runs')).subagents[0]!;
    const { subagents } = await get<SessionPageResponse>('/api/sessions/runs?subagents=summary');
    expect(subagents).toHaveLength(1);
    expect(subagents[0]).toMatchObject({ ...run, startedAt: thread[0]!.timestamp, messageCount: 5 });
  });
});

describe('a queued record that holds no message', () => {
  it('is in neither the thread nor the index, and takes no other record with it', async () => {
    expect((await page('malformed')).thread.map((t) => t.uuid)).toEqual(['u1', 'u2', 'q1', 'a1']);
    expect(await indexed('malformed')).toEqual(['a1', 'q1', 'u1', 'u2']);
  });
});
