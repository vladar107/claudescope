import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync, type ReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  SessionDetailResponse,
  SessionPageResponse,
  SubagentRun,
  SubagentSummary,
  SubagentThreadsResponse,
  ThreadItem,
} from '@claudescope/shared';
import { jsonl } from './helpers.js';
import { mirrorRoot, rows as sqlRows, sandboxEnv, writeMirrorMachine } from './mirror-fixture.js';

const opened = vi.hoisted(() => ({ streams: [] as { path: string; stream: ReadStream }[] }));

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const createReadStream: typeof original.createReadStream = (path, options) => {
    const stream = original.createReadStream(path, options);
    opened.streams.push({ path: String(path), stream });
    return stream;
  };
  return { ...original, createReadStream };
});

const box = sandboxEnv('claudescope-page-');
const projectDir = join(box.localRoots['claude-code'], 'enc-page');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

type Row = Record<string, unknown>;
const at = (s: number): string => new Date(Date.UTC(2026, 2, 1, 9, 0, s)).toISOString();
const text = (value: string) => ({ type: 'text', text: value });
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
const call = (id: string, name: string, input: unknown = {}) => ({ type: 'tool_use', id, name, input });
const agentCall = (id: string, description: string, prompt: string) =>
  call(id, 'Agent', { description, prompt, subagent_type: 'Explore' });
const result = (id: string, content: unknown, is_error = false) => ({ type: 'tool_result', tool_use_id: id, content, is_error });

const user = (sessionId: string, uuid: string, s: number, content: unknown): Row => ({
  sessionId, cwd: '/tmp/page', version: '2.1.0', type: 'user', uuid, parentUuid: null, isSidechain: false, timestamp: at(s),
  message: { role: 'user', content },
});
const reply = (sessionId: string, uuid: string, s: number, content: unknown, message: Row = {}): Row => ({
  ...user(sessionId, uuid, s, content),
  type: 'assistant',
  message: {
    role: 'assistant', model: 'claude-opus-4-8', id: `m-${uuid}`, content,
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 1 },
    ...message,
  },
});

const mainFile = (id: string): string => join(projectDir, `${id}.jsonl`);
const runFile = (id: string, agentId: string, dir = ''): string => join(projectDir, id, 'subagents', dir, `agent-${agentId}.jsonl`);

function write(path: string, events: Row[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(events));
}

function writeRun(path: string, events: Row[], meta?: Row): void {
  write(path, events.map((e) => ({ ...e, isSidechain: true })));
  if (meta) writeFileSync(path.replace(/\.jsonl$/, '.meta.json'), JSON.stringify(meta));
}

const EDITS = [
  call('e-edit', 'Edit', { file_path: '/tmp/page/z.ts', old_string: 'a', new_string: 'b' }),
  call('e-write', 'Write', { file_path: '/tmp/page/new "é".ts', content: 'x' }),
  call('e-multi', 'MultiEdit', { file_path: '/tmp/page/a.ts', edits: [{ old_string: 'a', new_string: 'b' }] }),
  call('e-again', 'Edit', { file_path: '/tmp/page/z.ts', old_string: 'b', new_string: 'c' }),
];

function writeTotals(): void {
  const id = 'totals';
  const runs: Record<string, Row[]> = {
    // One API call over several rows, whose usage grows. A tool result is not a turn.
    split: [
      user(id, 'sp-u1', 1, 'split it'),
      reply(id, 'sp-a1', 2, [{ type: 'thinking', thinking: '', signature: 'x' }], { id: 'one', usage: { input_tokens: 7, output_tokens: 1 } }),
      reply(id, 'sp-a2', 3, [text('on it')], { id: 'one', usage: { input_tokens: 7, output_tokens: 90 } }),
      reply(id, 'sp-a3', 4, [call('sp-t1', 'Bash'), call('sp-t2', 'Grep')], { id: 'one', usage: { input_tokens: 7, output_tokens: 90 } }),
      user(id, 'sp-u2', 5, [result('sp-t1', 'ok'), result('sp-t2', 'no', true)]),
      reply(id, 'sp-a4', 6, [text('no id')], { id: undefined }),
      reply(id, 'sp-a5', 7, [text('no id')], { id: undefined }),
      reply(id, 'sp-a6', 8, [text('no usage')], { usage: undefined }),
    ],
    edits: [user(id, 'ed-u1', 1, 'edit it'), reply(id, 'ed-a1', 2, EDITS), user(id, 'ed-u2', 3, [result('e-edit', 'failed', true)])],
    // Not in order of time, and without metadata, so that its first prompt names and links it.
    shuffled: [
      user(id, 'sh-u2', 9, 'a later prompt'),
      reply(id, 'sh-a1', 10, [text('hello')]),
      user(id, 'sh-u1', 1, 'prompt of shuffled'),
    ],
    // A run can start with a reply, and its first records can hold no turn.
    replyfirst: [
      user(id, 'rf-u0', 1, [result('gone', 'result of a call that is not here')]),
      reply(id, 'rf-a1', 2, [text('resuming')]),
      user(id, 'rf-u1', 3, `go on ${'long '.repeat(40)}`),
    ],
    truncated: [user(id, 'br-u1', 1, 'odd bytes'), reply(id, 'br-a1', 2, [text('nul \u0000 byte')])],
    compacted: [
      user(id, 'co-u1', 1, 'work on'),
      reply(id, 'co-a1', 2, [text('working')]),
      { ...user(id, 'co-s1', 3, undefined), type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } },
      { ...user(id, 'co-u2', 4, 'summary of it'), isCompactSummary: true },
    ],
  };
  const names = Object.keys(runs);
  write(mainFile(id), [
    user(id, 'to-u1', 0, 'start'),
    reply(id, 'to-a1', 1, names.map((n) => agentCall(`call-${n}`, `do ${n}`, `prompt of ${n}`))),
  ]);
  for (const [n, events] of Object.entries(runs)) {
    const meta = { agentType: 'Explore', description: `do ${n}`, toolUseId: `call-${n}` };
    writeRun(runFile(id, n), events, n === 'shuffled' ? undefined : meta);
  }
  appendFileSync(runFile(id, 'truncated'), '{"type":"assistant","uuid":"half');
}

function writeNested(): void {
  const id = 'nested';
  write(mainFile(id), [
    user(id, 'ne-u1', 0, 'start'),
    reply(id, 'ne-a1', 1, [
      agentCall('call-parent', 'parent', 'be a parent'),
      agentCall('call-twin-1', 'twin', 'first of two'),
      agentCall('call-twin-2', 'twin', 'second of two'),
      agentCall('call-legacy', 'named otherwise', 'linked by this prompt\nand its second line'),
    ]),
    reply(id, 'ne-a2', 2, [call('call-flow', 'Workflow', { script: 'x' })]),
    user(id, 'ne-u2', 3, [result('call-flow', 'started wf_main')]),
  ]);
  writeRun(
    runFile(id, 'parent'),
    [
      user(id, 'pa-u1', 1, 'be a parent'),
      reply(id, 'pa-a1', 2, [agentCall('call-child', 'child', 'be a child'), agentCall('call-twin-3', 'twin', 'first of two')]),
      reply(id, 'pa-a2', 3, [call('call-inner-flow', 'Workflow', {})]),
      user(id, 'pa-u2', 4, [result('call-inner-flow', 'started wf_inner')]),
    ],
    { agentType: 'Explore', description: 'parent', toolUseId: 'call-parent' },
  );
  const leaf = (agentId: string, prompt: string, meta?: Row, dir?: string): void =>
    writeRun(runFile(id, agentId, dir), [user(id, `${agentId}-u1`, 5, prompt), reply(id, `${agentId}-a1`, 6, [text(`report of ${agentId}`)])], meta);
  leaf('child', 'be a child', { agentType: 'Explore', description: 'child', toolUseId: 'call-child', parentAgentId: 'parent' });
  leaf('twin-c', 'first of two', { agentType: 'Explore', description: 'twin', parentAgentId: 'parent' });
  leaf('twin-a', 'second of two', { agentType: 'Explore', description: 'twin' });
  leaf('twin-b', 'first of two', { agentType: 'Explore', description: 'twin' });
  leaf('legacy', 'linked by this prompt\nand its second line');
  leaf('lost', 'nobody called this one');
  leaf('step', 'a step', { agentType: 'workflow-subagent' }, join('workflows', 'wf_main'));
  leaf('inner', 'an inner step', { agentType: 'workflow-subagent', parentAgentId: 'parent' }, join('workflows', 'wf_inner'));
}

/** A run whose file is far larger than the start that holds its prompt. */
function writeBig(id: string): void {
  write(mainFile(id), [user(id, `${id}-u1`, 0, 'start'), reply(id, `${id}-a1`, 1, [agentCall('call-big', 'big', 'be big'), agentCall('call-small', 'small', 'be small')])]);
  writeRun(
    runFile(id, 'big'),
    [
      user(id, `${id}-b-u1`, 1, 'be big'),
      reply(id, `${id}-b-a1`, 2, [call('b-shot', 'Read')]),
      user(id, `${id}-b-u2`, 3, [result('b-shot', [text('a caption'), image])]),
      ...Array.from({ length: 40 }, (_, i) => reply(id, `${id}-b-r${i}`, 4 + i, [text(`${i} ${'long text '.repeat(5_000)}`)])),
    ],
    { agentType: 'Explore', description: 'big', toolUseId: 'call-big' },
  );
  writeRun(runFile(id, 'small'), [user(id, `${id}-s-u1`, 1, 'be small'), reply(id, `${id}-s-a1`, 2, [text('small')])], {
    agentType: 'Explore', description: 'small', toolUseId: 'call-small',
  });
}

const TURNS = 60;
const longRows = (id: string): Row[] => [
  reply(id, `${id}-0`, 0, [call('late', 'Bash', { command: 'sleep' })]),
  ...Array.from({ length: TURNS - 1 }, (_, i) => reply(id, `${id}-${i + 1}`, i + 1, [text(`turn ${i + 1}`)])),
];

const M1 = randomUUID();

/** A run of the mirrored session that also holds rows of a session this machine has itself. */
function writeShadowed(): void {
  const root = join(mirrorRoot(box.mirrorDir, M1, 'claude-code'), 'enc-page');
  const id = 'sh-mirror';
  write(mainFile('sh-local'), [user('sh-local', 'shl-u1', 0, 'mine')]);
  write(join(root, `${id}.jsonl`), [user(id, 'shm-u1', 0, 'start'), reply(id, 'shm-a1', 1, [agentCall('call-mixed', 'mixed', 'mix')])]);
  writeRun(
    join(root, id, 'subagents', 'agent-mixed.jsonl'),
    [
      user(id, 'mi-u1', 1, 'mix'),
      user('sh-local', 'mi-u2', 2, 'a row of the other session'),
      reply('sh-local', 'mi-a1', 3, [text('its reply'), call('mi-e', 'Write', { file_path: '/tmp/page/mixed.ts', content: 'x' })]),
      reply(id, 'mi-a2', 4, [text('done')]),
    ],
    { agentType: 'Explore', description: 'mixed', toolUseId: 'call-mixed' },
  );
}

let copilotEvent = 0;
const copilot = (type: string, data: unknown, agentId?: string): Row => ({
  type, data, id: `ce${copilotEvent++}`, timestamp: at(copilotEvent), parentId: null, ...(agentId ? { agentId } : {}),
});
const copilotFile = join(box.localRoots.copilot, 'cop', 'events.jsonl');

function writeCopilot(): void {
  const task = (toolCallId: string, description: string) => ({ toolCallId, name: 'task', arguments: { description, prompt: `${description} please` } });
  const message = (content: string, toolRequests: unknown[] = []) => ({ messageId: `cm${copilotEvent}`, model: 'gpt-5-mini', content, toolRequests });
  const edit = { path: '/tmp/page/cop.ts', old_str: 'a', new_str: 'b' };
  write(copilotFile, [
    copilot('session.start', { sessionId: 'cop', context: { cwd: '/tmp/page' } }),
    copilot('user.message', { content: 'look around' }),
    copilot('assistant.message', message('delegating', [task('c-one', 'one'), task('c-two', 'two')])),
    copilot('subagent.started', { toolCallId: 'c-one', agentName: 'explore' }, 'c-one'),
    copilot('subagent.started', { toolCallId: 'c-two', agentName: 'explore' }, 'c-two'),
    copilot('assistant.message', message('one edits', [{ toolCallId: 'c-edit', name: 'edit', arguments: edit }]), 'c-one'),
    copilot('tool.execution_complete', { toolCallId: 'c-edit', success: true, result: { content: 'edited' } }, 'c-one'),
    copilot('assistant.message', message('one delegates', [task('c-in', 'inner')]), 'c-one'),
    copilot('subagent.started', { toolCallId: 'c-in', agentName: 'read' }, 'c-one'),
    copilot('assistant.message', message('inner reads'), 'c-in'),
    copilot('assistant.message', message('two reads'), 'c-two'),
  ]);
}

function writePi(): void {
  const base = join(box.localRoots.pi, '--tmp-page--', '2026-01-01T10-00-00-000Z_parent');
  const session = (id: string) => ({ type: 'session', version: 3, id, timestamp: at(0), cwd: '/tmp/page' });
  const message = (s: number, m: unknown) => ({ type: 'message', id: `p${s}`, timestamp: at(s), message: m });
  write(`${base}.jsonl`, [session('pi-page'), message(1, { role: 'user', content: [text('see')] })]);
  write(join(base, 'run-a', 'run-0', 'session.jsonl'), [
    session('pi-child'),
    message(2, { role: 'assistant', model: 'm', provider: 'p', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/tmp/x.png' } }] }),
    message(3, { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [text('Read image'), { type: 'image', data: PNG, mimeType: 'image/png' }] }),
  ]);
}

let app: FastifyInstance;
let reindex: () => Promise<unknown>;
let closeConnection: () => Promise<void>;
let loads: string[][] = [];

beforeAll(async () => {
  writeMirrorMachine(box.mirrorDir, M1);
  writeTotals();
  writeNested();
  for (const id of ['big', 'behind', 'fresh']) writeBig(id);
  for (const id of ['grows', 'late', 'rewritten', 'shorter', 'garbage']) write(mainFile(id), longRows(id));
  write(mainFile('short'), longRows('short').slice(0, 5));
  writeShadowed();
  writeCopilot();
  writePi();

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  ({ reindex } = await import('../src/data/indexing/index.js'));
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  const { connectorById } = await import('../src/connectors/registry.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();

  const connector = connectorById('claude-code');
  const load = connector.loadSession.bind(connector);
  vi.spyOn(connector, 'loadSession').mockImplementation((id, paths, opts) => {
    loads.push(paths);
    return load(id, paths, opts);
  });
});

beforeEach(() => {
  loads = [];
  opened.streams = [];
});

afterAll(async () => {
  vi.restoreAllMocks();
  await app?.close();
  await closeConnection?.();
  rmSync(box.work, { recursive: true, force: true });
});

async function get<T>(url: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url: `/api/sessions/${url}` });
  expect([url, res.statusCode]).toEqual([url, 200]);
  return res.json();
}

const full = (id: string): Promise<SessionDetailResponse> => get(`${id}?images=url`);
const page = (id: string, query: Record<string, string> = {}): Promise<SessionPageResponse> =>
  get(`${id}?${new URLSearchParams({ images: 'url', subagents: 'summary', ...query })}`);
const threads = async (id: string, query: Record<string, string> = {}): Promise<SubagentThreadsResponse['runs']> =>
  (await get<SubagentThreadsResponse>(`${id}/subagents?${new URLSearchParams(query)}`)).runs;

const EDIT_TOOLS = ['Edit', 'MultiEdit', 'Write'];

/** What the summary of a run has to say, from the run in the default answer. */
function summaryOf({ thread, slug: _, ...run }: SubagentRun): Omit<SubagentSummary, 'version'> {
  const edited = thread.flatMap((t) =>
    t.blocks.flatMap((b) => (b.kind === 'tool' && EDIT_TOOLS.includes(b.name) ? [(b.input as { file_path: string }).file_path] : [])),
  );
  return { ...run, startedAt: thread[0]!.timestamp, ...(edited.length > 0 ? { editedFiles: [...new Set(edited)].sort() } : {}) };
}

function withoutVersion({ version, slug: _, ...run }: SubagentSummary): Omit<SubagentSummary, 'version'> {
  expect(version).toEqual(expect.any(String));
  expect(version).not.toBe('');
  return run.editedFiles ? { ...run, editedFiles: [...run.editedFiles].sort() } : run;
}

async function expectSummariesOfFull(id: string): Promise<SessionPageResponse> {
  const { thread, subagents, meta } = await full(id);
  const answer = await page(id);
  expect(answer.subagents.map(withoutVersion)).toEqual(subagents.map(summaryOf));
  expect(answer.thread).toEqual(thread);
  expect(answer.meta).toEqual(meta);
  return answer;
}

const versions = (runs: { agentId: string; version: string }[]): Record<string, string> =>
  Object.fromEntries(runs.map((r) => [r.agentId, r.version]));

async function expectThreadsOfFull(id: string): Promise<void> {
  const { subagents } = await full(id);
  const runs = await threads(id);
  expect(runs.map((r) => [r.agentId, r.thread])).toEqual(subagents.map((r) => [r.agentId, r.thread]));
  expect(versions(runs)).toEqual(versions((await page(id)).subagents));
}

describe('GET /api/sessions/:id?subagents=summary', () => {
  it.each(['split', 'edits', 'shuffled', 'replyfirst', 'truncated', 'compacted'])('says of a run what the default answer says (%s)', async (agentId) => {
    const run = (await full('totals')).subagents.find((r) => r.agentId === agentId)!;
    const summary = (await page('totals')).subagents.find((r) => r.agentId === agentId)!;
    expect(withoutVersion(summary)).toEqual(summaryOf(run));
  });

  it('links nested runs, workflow runs, twins and runs without metadata as the default answer does', async () => {
    const { subagents } = await expectSummariesOfFull('nested');
    expect(Object.fromEntries(subagents.map((r) => [r.agentId, [r.toolUseId, r.parentAgentId]]))).toEqual({
      parent: ['call-parent', undefined],
      child: ['call-child', 'parent'],
      'twin-a': ['call-twin-1', undefined],
      'twin-b': ['call-twin-2', undefined],
      'twin-c': ['call-twin-3', 'parent'],
      legacy: ['call-legacy', undefined],
      lost: [undefined, undefined],
      step: ['call-flow', undefined],
      inner: ['call-inner-flow', 'parent'],
    });
  });

  it('counts the rows that the index leaves to another copy of their session', async () => {
    const { subagents } = await expectSummariesOfFull('sh-mirror');
    expect(await sqlRows(`SELECT count(*)::INT AS n FROM shadowed_sessions WHERE file_path LIKE '%agent-mixed.jsonl'`)).toEqual([{ n: 1 }]);
    expect(subagents[0]).toMatchObject({ messageCount: 4, toolCallCount: 1, editedFiles: ['/tmp/page/mixed.ts'] });
  });

  it('reads no more of a run than its start while the index is current for it', async () => {
    const { subagents } = await page('big');
    expect(subagents.map((r) => [r.agentId, r.messageCount])).toEqual([['big', 42], ['small', 2]]);
    expect(loads.flat()).toEqual([mainFile('big')]);
    const ofBig = opened.streams.filter((s) => s.path === runFile('big', 'big'));
    const size = readFileSync(runFile('big', 'big')).length;
    expect(ofBig.reduce((sum, { stream }) => sum + stream.bytesRead, 0)).toBeLessThan(size / 2);
  });

  it('is never older than a file that grew after the last index pass, and reads only that one in full', async () => {
    const before = await expectSummariesOfFull('behind');
    appendFileSync(runFile('behind', 'small'), jsonl([
      reply('behind', 'be-a2', 50, [agentCall('call-grand', 'big', 'spawned late'), EDITS[0]]),
      reply('behind', 'be-a3', 51, [text('more')]),
    ]));
    loads = [];
    const after = await page('behind');
    expect(loads.flat().sort()).toEqual([mainFile('behind'), runFile('behind', 'small')].sort());
    await expectSummariesOfFull('behind');
    expect(after.subagents[1]).toMatchObject({ messageCount: 4, editedFiles: ['/tmp/page/z.ts'] });
    expect(after.subagents[0]).toEqual(before.subagents[0]);
    expect(after.subagents[1]!.version).not.toBe(before.subagents[1]!.version);

    await reindex();
    expect(versions((await page('behind')).subagents)).toEqual(versions(after.subagents));
  });

  it('lists every run whatever part of the main thread is asked for', async () => {
    const { subagents } = await page('nested');
    for (const query of [{ tail: '1' }, { offset: '0', limit: '1' }] as Record<string, string>[]) {
      const part = await page('nested', query);
      expect(part.thread).toHaveLength(1);
      expect(part.window!.total).toBe(3);
      expect(part.subagents).toEqual(subagents);
    }
  });

  it('leaves the default answer without any of its fields', async () => {
    const answer = await get<SessionDetailResponse>('nested');
    expect(Object.keys(answer)).toEqual(['meta', 'thread', 'subagents', 'resume']);
    for (const run of answer.subagents) {
      expect(run.thread.length).toBeGreaterThan(0);
      for (const key of ['version', 'startedAt', 'editedFiles']) expect(run).not.toHaveProperty(key);
    }
  });
});

describe('GET /api/sessions/:id?settled=', () => {
  const uuids = (thread: ThreadItem[]): string[] => thread.map((t) => t.uuid);

  it('gives only the turns after the settled ones, over several updates', async () => {
    const first = await page('grows');
    expect(first.window).toBeUndefined();
    let known = first;
    for (const n of [1, 2]) {
      appendFileSync(mainFile('grows'), jsonl(Array.from({ length: 25 }, (_, i) => reply('grows', `g${n}-${i}`, 100 * n + i, [text('more')]))));
      const whole = (await full('grows')).thread;
      const update = await page('grows', { settled: known.settled });
      const { offset, limit, total } = update.window!;
      expect(offset).toBeGreaterThan(0);
      expect(update.thread).toHaveLength(limit);
      expect(total).toBe(whole.length);
      expect([...known.thread.slice(0, offset), ...update.thread]).toEqual(whole);
      expect(update.settled).not.toBe(known.settled);
      known = { ...update, thread: whole };
    }
    const missedOne = await page('grows', { settled: first.settled });
    expect([...first.thread.slice(0, missedOne.window!.offset), ...missedOne.thread]).toEqual(known.thread);
  });

  it('gives the whole thread when a settled turn has changed', async () => {
    const changes: Record<string, () => void> = {
      late: () => appendFileSync(mainFile('late'), jsonl([user('late', 'late-r', 99, [result('late', 'finished')])])),
      rewritten: () => write(mainFile('rewritten'), longRows('rewritten').map((r, i) => (i === 3 ? reply('rewritten', 'rewritten-3', 3, [text('turn x')]) : r))),
      shorter: () => write(mainFile('shorter'), longRows('shorter').slice(0, 10)),
    };
    for (const [id, change] of Object.entries(changes)) {
      const { settled } = await page(id);
      expect((await page(id, { settled })).window).toBeDefined();
      change();
      const update = await page(id, { settled });
      expect([id, update.window]).toEqual([id, undefined]);
      expect(update.thread).toEqual((await full(id)).thread);
    }
    expect((await full('late')).thread[0]!.blocks[0]).toMatchObject({ result: { content: [text('finished')] } });
  });

  it('gives the whole thread for a value that names nothing', async () => {
    const { settled } = await page('garbage');
    const digest = settled.replace(/^\d+/, '');
    const values = ['', 'x', '0', '-1', '1e9', '0:', `7${digest}`, `999999999999${digest}`, `-3${digest}`, settled.slice(0, -1), (await page('late')).settled, "' OR 1=1 --"];
    for (const value of values) {
      const answer = await page('garbage', { settled: value });
      expect([value, answer.window, uuids(answer.thread).length]).toEqual([value, undefined, TURNS]);
    }
    const { settled: ofShort, thread } = await page('short');
    const again = await page('short', { settled: ofShort });
    expect(again.window).toBeUndefined();
    expect(again.thread).toEqual(thread);
  });
});

describe('GET /api/sessions/:id/subagents', () => {
  it.each(['totals', 'nested', 'big', 'sh-mirror', 'cop', 'pi-page'])('gives the threads of the default answer, with the versions of the summaries (%s)', async (id) => {
    await expectThreadsOfFull(id);
  });

  it('gives and reads only the runs that ids name', async () => {
    const [small] = await threads('big', { ids: 'small,unknown' });
    expect(loads).toEqual([[runFile('big', 'small')]]);
    expect(small!.agentId).toBe('small');
    expect((await threads('nested', { ids: 'inner,legacy' })).map((r) => r.agentId).sort()).toEqual(['inner', 'legacy']);
    expect(await threads('nested', { ids: 'unknown' })).toEqual([]);
    expect(await threads('nested', { ids: '' })).toEqual([]);
    expect((await threads('cop', { ids: 'c-two' })).map((r) => r.agentId)).toEqual(['c-two']);
  });

  it.each([['big', 'big'], ['pi-page', undefined]])('links images that the images route serves (%s)', async (id, agentId) => {
    const runs = await threads(id, agentId ? { ids: agentId } : {});
    const [url] = JSON.stringify(runs).match(/\/api\/sessions\/[^"]*\/images\/[^"]*/) ?? [];
    expect(JSON.stringify(runs)).not.toContain(PNG);
    const res = await app.inject({ method: 'GET', url: url! });
    expect([res.statusCode, res.rawPayload.toString('base64')]).toEqual([200, PNG]);
  });

  it('finds the run that holds a turn or the message with its tool results', async () => {
    const holding = async (id: string, turn: string): Promise<string[]> => (await threads(id, { turn })).map((r) => r.agentId);
    expect(await holding('fresh', 'fresh-b-r7')).toEqual(['big']);
    expect(loads).toEqual([[runFile('fresh', 'big')]]);
    expect(await holding('fresh', 'fresh-b-u2')).toEqual(['big']);
    expect(await holding('nested', 'pa-u2')).toEqual(['parent']);
    for (const turn of ['fresh-u1', 'fresh-a1', 'unknown', '', `x' OR '1'='1`]) expect([turn, await holding('fresh', turn)]).toEqual([turn, []]);

    appendFileSync(runFile('fresh', 'small'), jsonl([
      reply('fresh', 'fr-new', 60, [call('fr-t', 'Bash')]),
      user('fresh', 'fr-res', 61, [result('fr-t', 'ok')]),
    ]));
    appendFileSync(mainFile('fresh'), jsonl([user('fresh', 'fr-main', 62, 'new in the main thread')]));
    expect(await holding('fresh', 'fr-new')).toEqual(['small']);
    expect(await holding('fresh', 'fr-res')).toEqual(['small']);
    expect(await holding('fresh', 'fr-main')).toEqual([]);
  });

  it('answers 400 to ids with a turn and 404 for an unknown session', async () => {
    const status = async (url: string): Promise<number> => (await app.inject({ method: 'GET', url: `/api/sessions/${url}` })).statusCode;
    expect(await status('nested/subagents?ids=child&turn=pa-u1')).toBe(400);
    for (const query of ['', '?ids=child', '?turn=pa-u1']) expect(await status(`nope/subagents${query}`)).toBe(404);
  });
});

describe('runs that share one file', () => {
  it('are summarized as in the default answer, and only a run that changed gets a new version', async () => {
    const { subagents } = await expectSummariesOfFull('cop');
    expect(subagents.map((r) => [r.agentId, r.parentAgentId, r.editedFiles])).toEqual(
      expect.arrayContaining([['c-one', undefined, ['/tmp/page/cop.ts']], ['c-two', undefined, undefined], ['c-in', 'c-one', undefined]]),
    );
    const inner = (await full('cop')).subagents.find((r) => r.agentId === 'c-in')!;
    expect((await threads('cop', { turn: inner.thread[0]!.uuid })).map((r) => r.agentId)).toEqual(['c-in']);

    appendFileSync(copilotFile, jsonl([copilot('assistant.message', { messageId: 'late', model: 'gpt-5-mini', content: 'two reads on' }, 'c-two')]));
    const before = versions(subagents);
    const after = versions((await expectSummariesOfFull('cop')).subagents);
    expect(after['c-two']).not.toBe(before['c-two']);
    expect({ ...after, 'c-two': '' }).toEqual({ ...before, 'c-two': '' });
    await expectThreadsOfFull('cop');
  });
});
