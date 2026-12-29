import { get as httpGet, type IncomingHttpHeaders } from 'node:http';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { SessionDetailResponse } from '@claudescope/shared';
import type { AgentConnector } from '../src/connectors/types.js';
import { jsonl, ts } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-shared-load-'));
const projectDir = join(work, 'projects', 'enc-projL');
const grokDir = join(work, 'grok', encodeURIComponent('/tmp/grok'));

process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
process.env.GROK_SESSIONS_DIR = join(work, 'grok');
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const probe = vi.hoisted(() => ({
  /** Every request that reached the point where it can share a build. */
  joined: [] as { closed: AbortSignal }[],
  answers: [] as unknown[],
  chunks: [] as number[],
  poison: undefined as (() => never) | undefined,
}));

vi.mock('../src/data/sessions/shared-answer.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/data/sessions/shared-answer.js')>();
  const sharedAnswer: typeof original.sharedAnswer = (key, closed, build) => {
    probe.joined.push({ closed });
    return original.sharedAnswer(key, closed, build);
  };
  return { ...original, sharedAnswer };
});

vi.mock('../src/data/sessions/answer-chunks.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/data/sessions/answer-chunks.js')>();
  const answerChunks: typeof original.answerChunks = async (answer, signal) => {
    const last = { toJSON: probe.poison } as unknown as SessionDetailResponse['thread'][number];
    const given = probe.poison ? { ...answer, thread: [...answer.thread, last] } : answer;
    probe.answers.push(given);
    const chunks = await original.answerChunks(given, signal);
    probe.chunks.push(chunks.length);
    return chunks;
  };
  return { ...original, answerChunks };
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
// Longer than a chunk. One of the two has a surrogate pair across any given offset.
const LONG: Record<string, string> = { big0: '😀'.repeat((2 << 20) + 5), big1: `x${'😀'.repeat((2 << 20) + 5)}` };
const ODD_TEXT = 'lone \ud83d and \ude00, then \u2028 "quoted" \\ 漢字 😀';

const text = (value: string) => ({ type: 'text', text: value });
const call = (id: string, name: string, input: unknown = {}) => ({ type: 'tool_use', id, name, input });
const result = (id: string, content: unknown) => ({ type: 'tool_result', tool_use_id: id, content });
let sec = 0;
const row = (sessionId: string, type: 'user' | 'assistant', uuid: string, content: unknown, extra: object = {}) => ({
  sessionId, cwd: '/tmp/projL', version: '2.1.0', type, uuid, parentUuid: null, isSidechain: false, timestamp: ts(sec++ % 60),
  message: { role: type, content, ...(type === 'assistant' ? { model: 'claude-opus-4-8', id: `m-${uuid}`, usage: { input_tokens: 1, output_tokens: 1 } } : {}) },
  ...extra,
});

function write(path: string, rows: unknown[]): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(rows));
  return path;
}
const mainFile = (id: string): string => join(projectDir, `${id}.jsonl`);
const subFile = (id: string): string => join(projectDir, id, 'subagents', 'agent-aaaa.jsonl');

function writeSession(id: string): void {
  write(mainFile(id), [
    row(id, 'user', `${id}-u1`, [text(ODD_TEXT), { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]),
    row(id, 'assistant', `${id}-a1`, [call('t1', 'Bash', { command: 'ls' }), call('t2', 'Agent', { description: 'Look closer', prompt: 'look closer' })]),
    row(id, 'user', `${id}-u2`, [result('t1', 'a long tool output 漢字'), result('t2', 'done')]),
    row(id, 'assistant', `${id}-a2`, [text('first reply')]),
    row(id, 'user', `${id}-u3`, 'go on'),
    row(id, 'assistant', `${id}-a3`, [text('second reply')]),
  ]);
  const inside = { isSidechain: true };
  write(subFile(id), [row(id, 'user', `${id}-s1`, 'look closer', inside), row(id, 'assistant', `${id}-s2`, [text('a close look 😀')], inside)]);
}

const grokChat = (id: string): string => join(grokDir, id, 'chat_history.jsonl');
const grokUser = (value: string) => ({ type: 'user', prompt_index: 0, content: [text(`<user_query>${value}</user_query>`)] });

function writeGrokSession(id: string, summary: object, chat: unknown[]): void {
  write(grokChat(id), chat);
  writeFileSync(
    join(grokDir, id, 'summary.json'),
    JSON.stringify({ info: { id, cwd: '/tmp/grok' }, created_at: ts(0), updated_at: ts(9), current_model_id: 'grok-4.5', ...summary }),
  );
}

function spawnGrokChild(parent: string, id: string): void {
  const dir = join(grokDir, parent, 'subagents', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'meta.json'),
    JSON.stringify({ subagent_id: id, parent_session_id: parent, child_session_id: id, subagent_type: 'scout', description: 'Map the caves', prompt: 'Map the caves.' }),
  );
  writeGrokSession(id, { session_kind: 'subagent' }, [grokUser('Map the caves.')]);
}

interface Hold { at: 'before' | 'after'; gate: Promise<void>; release: () => void }
interface Read { id: string; signal?: AbortSignal; outcome?: 'loaded' | 'rejected' }
const holds = new Map<string, Hold>();
let reads: Read[] = [];
const readIds = (): string[] => reads.map((r) => r.id);

/** Holds the reads of a session that start from now on: before their first file, or after their last. */
function holdReads(id: string, at: Hold['at'] = 'before'): () => void {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const release = (): void => {
    if (holds.get(id)?.gate === gate) holds.delete(id);
    open();
  };
  holds.set(id, { at, gate, release });
  return release;
}

const aborted = (signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) resolve();
    else signal?.addEventListener('abort', () => resolve(), { once: true });
  });

function holdLoadsOf(connector: AgentConnector): void {
  const load = connector.loadSession.bind(connector);
  vi.spyOn(connector, 'loadSession').mockImplementation(async (...args: Parameters<AgentConnector['loadSession']>) => {
    const read: Read = { id: args[0], signal: args[2]?.signal };
    reads.push(read);
    const hold = holds.get(args[0]);
    if (hold?.at === 'before') await Promise.race([hold.gate, aborted(read.signal)]);
    try {
      const data = await load(...args);
      read.outcome = 'loaded';
      if (hold?.at === 'after') await hold.gate;
      return data;
    } catch (err) {
      read.outcome = 'rejected';
      throw err;
    }
  });
}

interface Answer { status: number; headers: IncomingHttpHeaders; body: Buffer }
interface Client { answer: Promise<Answer>; leave: () => Promise<void> }

let app: FastifyInstance;
let sendErrors: Promise<void> | undefined;
let heldErrors = 0;
let port: number;
let closeConnection: () => Promise<void>;
const soon = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, { interval: 2, timeout: 5_000 });

function send(path: string): { answer: Promise<Answer>; hangUp: () => void } {
  let hangUp!: () => void;
  const answer = new Promise<Answer>((resolve, reject) => {
    const req = httpGet({ host: '127.0.0.1', port, path: `/api/sessions/${path}`, agent: false }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    hangUp = () => void req.destroy();
  });
  answer.catch(() => {});
  return { answer, hangUp };
}

const ask = (path: string): Promise<Answer> => send(path).answer;

/** Sends a request and waits until the server has it in a build or in the queue. */
async function joinBuild(path: string): Promise<Client> {
  const place = probe.joined.length;
  const { answer, hangUp } = send(path);
  const { closed } = await soon(() => probe.joined[place] ?? Promise.reject(new Error(`no request for ${path}`)));
  return {
    answer,
    leave: async () => {
      hangUp();
      await soon(() => expect(closed.aborted).toBe(true));
    },
  };
}

const allClosed = (): Promise<void> => soon(() => expect(probe.joined.filter((j) => !j.closed.aborted)).toEqual([]));

const slowClients: (() => void)[] = [];

/** Resolves once the answer has begun. The client then reads nothing, until `rest` or `hangUp`. */
function slowClient(path: string): Promise<{ rest: () => Promise<Buffer>; hangUp: () => void }> {
  return new Promise((resolve, reject) => {
    const req = httpGet({ host: '127.0.0.1', port, path: `/api/sessions/${path}`, agent: false }, (res) => {
      res.on('error', () => {});
      slowClients.push(() => void req.destroy());
      resolve({ rest: async () => Buffer.concat(await res.toArray()), hangUp: () => void req.destroy() });
    });
    req.on('error', reject);
  });
}

const textsOf = (body: Buffer): string[] => {
  const { thread, subagents } = JSON.parse(body.toString()) as SessionDetailResponse;
  return [...thread, ...subagents.flatMap((run) => run.thread)].flatMap((item) => item.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])));
};
const FULL = [ODD_TEXT, 'first reply', 'go on', 'second reply', 'look closer', 'a close look 😀'];

function expectFull(answer: Answer): void {
  expect(answer.status).toBe(200);
  expect(textsOf(answer.body)).toEqual(FULL);
}

const SESSIONS = ['share', 'params', 'grown', 'q1', 'q2', 'q3', 'q4', 'q5', 'fails', 'waits', 'left', 'half', 'stuck', 'bytes'];

beforeAll(async () => {
  for (const id of SESSIONS) writeSession(id);
  for (const id of Object.keys(LONG)) write(mainFile(id), [row(id, 'user', `${id}-u1`, 'short')]);
  write(mainFile('no-cwd'), [row('no-cwd', 'user', 'n-u1', 'where am I?', { cwd: undefined })]);
  writeGrokSession('grok-parent', {}, [grokUser('map the caves')]);

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  const { connectorById } = await import('../src/connectors/registry.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  app = Fastify();
  app.addHook('onSend', async (_req, reply) => {
    if (reply.statusCode !== 500 || !sendErrors) return;
    heldErrors += 1;
    await sendErrors;
  });
  await registerRoutes(app);
  await reindex();
  // Only the load reads this text: indexing it takes most of a minute.
  for (const [id, long] of Object.entries(LONG)) {
    write(mainFile(id), [
      row(id, 'user', `${id}-u1`, long),
      row(id, 'assistant', `${id}-a1`, [text(ODD_TEXT)]),
      row(id, 'user', `${id}-u2`, long),
      row(id, 'assistant', `${id}-a2`, [text('the end')]),
    ]);
  }
  for (const id of ['claude-code', 'grok']) holdLoadsOf(connectorById(id));
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});

beforeEach(async () => {
  // An answer is shared until its last response has closed.
  await allClosed();
  probe.joined = [];
  reads = [];
  probe.answers = [];
  probe.chunks = [];
});

afterEach(() => {
  probe.poison = undefined;
  for (const hangUp of slowClients.splice(0)) hangUp();
  for (const { release } of [...holds.values()]) release();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('overlapping requests for a session', () => {
  it('share one read and its bytes when they are equal', async () => {
    const release = holdReads('share');
    const clients = [await joinBuild('share?images=url'), await joinBuild('share?images=url'), await joinBuild('share?images=url')];
    release();
    const answers = await Promise.all(clients.map((c) => c.answer));
    expect(readIds()).toEqual(['share']);
    expect(probe.answers).toHaveLength(1);
    for (const answer of answers) {
      expectFull(answer);
      expect(answer.body.equals(answers[0]!.body)).toBe(true);
    }
  });

  it.each([
    ['', '?images=url'],
    ['', '?tail=1'],
    ['?tail=1', '?tail=2'],
    ['?limit=1', '?limit=2'],
    ['?offset=0&limit=1', '?offset=1&limit=1'],
    ['?around=params-u1&radius=0', '?around=params-a3&radius=0'],
    ['?around=params-a2&radius=0', '?around=params-a2&radius=1'],
    ['', '?maxToolChars=3'],
    ['?maxToolChars=3', '?maxToolChars=4'],
  ])('get their own answer for %j and %j', async (one, other) => {
    const alone = [await ask(`params${one}`), await ask(`params${other}`)];
    expect(alone[0]!.body.equals(alone[1]!.body)).toBe(false);

    const release = holdReads('params');
    const clients = [await joinBuild(`params${one}`), await joinBuild(`params${other}`)];
    release();
    for (const [i, client] of clients.entries()) expect((await client.answer).body.equals(alone[i]!.body)).toBe(true);
  });

  it.each([
    ['the transcript', mainFile('grown'), {}],
    ['a subagent transcript', subFile('grown'), { isSidechain: true }],
  ])('never get an answer read before %s changed', async (name, file, extra) => {
    const release = holdReads('grown', 'after');
    const early = await joinBuild('grown');
    await soon(() => expect(reads.map((r) => r.outcome)).toEqual(['loaded']));

    const added = `added to ${name}`;
    appendFileSync(file, jsonl([row('grown', 'assistant', `grown-${name}`, [text(added)], extra)]));
    const late = await joinBuild('grown');
    release();
    expect(textsOf((await late.answer).body)).toContain(added);
    expect((await early.answer).status).toBe(200);
  });

  it('never get an answer read before an index pass found a new subagent transcript', async () => {
    const { reindex } = await import('../src/data/indexing/index.js');
    const release = holdReads('grok-parent', 'after');
    const early = await joinBuild('grok-parent');
    await soon(() => expect(reads.map((r) => r.outcome)).toEqual(['loaded']));
    // The pass reads the session too, so only the early read may stay held.
    holds.delete('grok-parent');

    spawnGrokChild('grok-parent', 'grok-child');
    await reindex();
    const late = await joinBuild('grok-parent');
    expect(textsOf((await late.answer).body)).toEqual(['map the caves', 'Map the caves.']);
    release();
    expect(textsOf((await early.answer).body)).toEqual(['map the caves']);
  });
});

describe('the queue of builds', () => {
  it('runs two at a time, the others in the order they came, and never reads for clients that left it', async () => {
    const release = Object.fromEntries(['q1', 'q2', 'q3', 'q4', 'q5'].map((id) => [id, holdReads(id)]));
    const clients: Record<string, Client> = {};
    for (const id of ['q1', 'q2', 'q3', 'q4', 'q5']) clients[id] = await joinBuild(id);
    await soon(() => expect(readIds()).toEqual(['q1', 'q2']));

    await clients.q3!.leave();
    release.q2!();
    expectFull(await clients.q2!.answer);
    await soon(() => expect(readIds()).toEqual(['q1', 'q2', 'q4']));

    release.q1!();
    expectFull(await clients.q1!.answer);
    await soon(() => expect(readIds()).toEqual(['q1', 'q2', 'q4', 'q5']));
    release.q4!();
    release.q5!();
    expectFull(await clients.q4!.answer);
    expectFull(await clients.q5!.answer);
    expect(readIds()).toEqual(['q1', 'q2', 'q4', 'q5']);
  });

  it.each(['fails', 'is abandoned'])('gives the place of a build that %s to the next one', async (how) => {
    const releaseOther = holdReads('q1');
    const release = holdReads('fails');
    const other = await joinBuild('q1');
    const first = await joinBuild('fails');
    const next = await joinBuild('waits');
    await soon(() => expect(readIds()).toEqual(['q1', 'fails']));

    if (how === 'fails') {
      probe.poison = () => {
        probe.poison = undefined;
        throw new Error('unserializable');
      };
      release();
      expect((await first.answer).status).toBe(500);
    } else {
      await first.leave();
    }
    expectFull(await next.answer);
    expect(readIds()).toEqual(['q1', 'fails', 'waits']);
    releaseOther();
    expectFull(await other.answer);
  });
});

describe('clients that leave', () => {
  it('stop the read when the last one has left, and the same request then gets a full answer', async () => {
    holdReads('left');
    const clients = [await joinBuild('left'), await joinBuild('left')];
    await soon(() => expect(readIds()).toEqual(['left']));
    await clients[0]!.leave();
    expect(reads[0]!.signal!.aborted).toBe(false);
    await clients[1]!.leave();
    await soon(() => expect(reads.map((r) => r.outcome)).toEqual(['rejected']));
    expect(probe.answers).toEqual([]);

    holds.get('left')!.release();
    expectFull(await ask('left'));
  });

  it('do not take the answer from the one that stays, also when the first one leaves', async () => {
    const release = holdReads('half');
    const starter = await joinBuild('half');
    const stays = await joinBuild('half');
    await starter.leave();
    release();
    expectFull(await stays.answer);
    expect(readIds()).toEqual(['half']);
  });

  it('leave no trace for an equal request that comes while their read is still stopping', async () => {
    const release = holdReads('stuck', 'after');
    const gone = await joinBuild('stuck');
    await soon(() => expect(reads.map((r) => r.outcome)).toEqual(['loaded']));
    await gone.leave();
    const next = await joinBuild('stuck');
    release();
    expectFull(await next.answer);
    expect(readIds()).toEqual(['stuck', 'stuck']);
  });
});

describe('an answer that is still being sent', () => {
  it.each(['reads the rest', 'hangs up'])('is shared until its last client %s, and the next equal request reads again', async (how) => {
    const slow = await slowClient('big0');
    const second = await ask('big0');
    await soon(() => expect(probe.joined.map((j) => j.closed.aborted)).toEqual([false, true]));
    const third = await ask('big0');
    expect(textsOf(second.body).map((t) => t.length)).toEqual([LONG.big0, ODD_TEXT, LONG.big0, 'the end'].map((t) => t!.length));
    expect(third.body.equals(second.body)).toBe(true);
    expect(readIds()).toEqual(['big0']);
    expect(probe.answers).toHaveLength(1);
    expect(probe.joined[0]!.closed.aborted).toBe(false);

    if (how === 'hangs up') slow.hangUp();
    else expect((await slow.rest()).equals(second.body)).toBe(true);
    await allClosed();
    expect((await ask('big0')).body.equals(second.body)).toBe(true);
    expect(readIds()).toEqual(['big0', 'big0']);
  });

  it('holds no place in the queue of builds', async () => {
    await slowClient('big0');
    await slowClient('big1');
    const release = [holdReads('q1'), holdReads('q2')];
    const clients = [await joinBuild('q1'), await joinBuild('q2')];
    await soon(() => expect(readIds()).toEqual(['big0', 'big1', 'q1', 'q2']));
    expect(probe.joined.map((j) => j.closed.aborted)).toEqual([false, false, false, false]);
    for (const open of release) open();
    for (const client of clients) expectFull(await client.answer);
  });
});

describe('the body of the answer', () => {
  it.each([
    ['bytes', []],
    ['bytes?images=url', []],
    ['bytes?tail=2', ['window']],
    ['bytes?offset=1&limit=2&images=url', ['window']],
    ['bytes?around=bytes-a2&radius=1&maxToolChars=5', ['window']],
  ])('is JSON.stringify of the answer, byte for byte (%s)', async (path, window) => {
    const { status, headers, body } = await ask(path);
    expect(status).toBe(200);
    expect(probe.answers).toHaveLength(1);
    expect(body.equals(Buffer.from(JSON.stringify(probe.answers[0])))).toBe(true);
    expect(Object.keys(JSON.parse(body.toString()))).toEqual(['meta', 'thread', 'subagents', ...window, 'resume']);
    expect(headers['content-type']).toBe('application/json; charset=utf-8');
    expect(headers['content-length']).toBe(String(body.length));
  });

  it.each(Object.keys(LONG))('is the same with text longer than a chunk, non-ASCII and lone surrogates included (%s)', async (id) => {
    const { headers, body } = await ask(`${id}?images=url`);
    expect(probe.chunks[0]).toBeGreaterThan(1);
    expect(body.equals(Buffer.from(JSON.stringify(probe.answers[0])))).toBe(true);
    expect(headers['content-length']).toBe(String(body.length));
    // Compared one by one: a failed toEqual would print megabytes.
    const expected = [LONG[id], ODD_TEXT, LONG[id], 'the end'];
    expect(textsOf(body).map((t, i) => t === expected[i])).toEqual([true, true, true, true]);
  });

  it('has no resume key for a session without a directory', async () => {
    expect(Object.keys(JSON.parse((await ask('no-cwd')).body.toString()))).toEqual(['meta', 'thread', 'subagents']);
  });
});

describe('an answer that fails', () => {
  it('while it is serialized, after several chunks, is a clean 500 for every client, and the next request works', async () => {
    let failures = 0;
    probe.poison = () => {
      failures += 1;
      throw new Error('unserializable');
    };
    const release = holdReads('big0');
    const clients = [await joinBuild('big0'), await joinBuild('big0')];
    release();
    for (const client of clients) {
      const { status, headers, body } = await client.answer;
      expect([status, body.toString(), headers['content-type']]).toEqual([
        500, '{"error":"Internal Server Error"}', 'application/json; charset=utf-8',
      ]);
    }
    expect(failures).toBe(1);

    probe.poison = undefined;
    const again = await ask('big0');
    expect(again.status).toBe(200);
    expect(textsOf(again.body)).toHaveLength(4);
  });

  it('is not given to an equal request that comes while a client still waits for the error', async () => {
    let release!: () => void;
    sendErrors = new Promise((resolve) => (release = resolve));
    probe.poison = () => {
      throw new Error('unserializable');
    };
    try {
      const failed = await joinBuild('fails');
      await soon(() => expect(heldErrors).toBe(1));
      probe.poison = undefined;
      expectFull(await ask('fails'));
      expect(probe.joined[0]!.closed.aborted).toBe(false);
      release();
      expect((await failed.answer).status).toBe(500);
      expect(readIds()).toEqual(['fails', 'fails']);
    } finally {
      sendErrors = undefined;
      release();
    }
  });

  it('for an unknown session is a 404', async () => {
    const { status, body } = await ask('nope');
    expect([status, body.toString()]).toEqual([404, '{"error":"Session not found"}']);
  });
});
