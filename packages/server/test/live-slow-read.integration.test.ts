import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { LiveResponse, LiveSessionDetail } from '@claudescope/shared';
import type { AgentConnector } from '../src/connectors/types.js';
import { jsonl, sleep } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-live-slow-'));
const projectDir = join(work, 'projects', 'enc-projSlow');

process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const IDS = ['sessOk', 'sessSlow', 'sessBroken', 'sessTwice', 'sessBoth', 'sessKnown', 'sessLong', 'sessFull', 'sessFullAgain', 'sessLate', 'sessLongFail', 'sessJoined', 'sessWindows', 'sessLogList', 'sessLogDetail'];

const fileOf = (id: string): string => join(projectDir, `${id}.jsonl`);
const base = (id: string) => ({ sessionId: id, cwd: '/tmp/projSlow', version: '2.1.0', isSidechain: false });
const assistant = (id: string, uuid: string, parentUuid: string, block: unknown) => ({
  ...base(id), type: 'assistant', uuid, parentUuid, timestamp: new Date().toISOString(),
  message: { role: 'assistant', model: 'claude-opus-4-8', id: `m-${uuid}`, content: [block], usage: { input_tokens: 1, output_tokens: 1 } },
});

function writeIdleSession(id: string): void {
  writeFileSync(
    fileOf(id),
    jsonl([
      { ...base(id), type: 'user', uuid: `${id}-u1`, parentUuid: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'go' } },
      assistant(id, `${id}-a1`, `${id}-u1`, { type: 'text', text: 'all done' }),
    ]),
  );
}

// Its open call is 20 minutes old: running for the 60 minute window, not for the default of 15.
function writeOldSubagent(id: string): void {
  const dir = join(projectDir, id, 'subagents');
  mkdirSync(dir, { recursive: true });
  const row = assistant(id, `${id}-s1`, '', { type: 'tool_use', id: 'toolu_sub', name: 'Bash', input: { command: 'sleep 9' } });
  writeFileSync(join(dir, 'agent-old.jsonl'), jsonl([{ ...row, isSidechain: true, parentUuid: null, timestamp: new Date(Date.now() - 20 * 60_000).toISOString() }]));
}

const startTool = (id: string): void =>
  appendFileSync(fileOf(id), jsonl([assistant(id, `${id}-a2`, `${id}-a1`, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 9' } })]));

const finishTool = (id: string): void =>
  appendFileSync(
    fileOf(id),
    jsonl([
      { ...base(id), type: 'user', uuid: `${id}-u2`, parentUuid: `${id}-a2`, timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } },
      assistant(id, `${id}-a3`, `${id}-u2`, { type: 'text', text: 'finished' }),
    ]),
  );

const held = new Map<string, { gate: Promise<void>; release: () => void }>();
const failing = new Set<string>();
let reads: { id: string; running: boolean }[] = [];
let logged: { sessionId?: string; msg: string }[] = [];

function holdReads(id: string): () => void {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const release = (): void => {
    held.delete(id);
    open();
  };
  held.set(id, { gate, release });
  return release;
}
const readsOf = (id: string) => reads.filter((r) => r.id === id);

const realNow = Date.now.bind(Date);
let clockOffset = 0;

let app: FastifyInstance;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  mkdirSync(projectDir, { recursive: true });
  for (const id of IDS) writeIdleSession(id);
  writeOldSubagent('sessWindows');

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  const { connectorById } = await import('../src/connectors/registry.js');
  const connector = connectorById('claude-code');
  const load = connector.loadSession.bind(connector);
  vi.spyOn(connector, 'loadSession').mockImplementation(async (...args: Parameters<AgentConnector['loadSession']>) => {
    const read = { id: args[0], running: true };
    reads.push(read);
    try {
      await held.get(args[0])?.gate;
      if (failing.has(args[0])) throw new Error('unreadable transcript');
      return await load(...args);
    } finally {
      read.running = false;
    }
  });
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset);
  app = Fastify({ logger: { level: 'warn', stream: { write: (line: string) => void logged.push(JSON.parse(line)) } } });
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

beforeEach(() => {
  reads = [];
  logged = [];
});

afterEach(() => {
  for (const { release } of [...held.values()]) release();
  failing.clear();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const list = async (q = ''): Promise<Record<string, string>> => {
  const body = (await app.inject({ method: 'GET', url: `/api/live${q}` })).json() as LiveResponse;
  return Object.fromEntries(body.sessions.map((s) => [s.meta.id, s.state]));
};
const detail = async (id: string): Promise<string> =>
  ((await app.inject({ method: 'GET', url: `/api/live/${id}` })).json() as LiveSessionDetail).session.state;
const listAndDetail = async (id: string): Promise<(string | undefined)[]> => {
  const [states, one] = await Promise.all([list(), detail(id)]);
  return [states[id], one];
};

// A held read never ends by itself, so an answer that waits for it would hang until the test times out.
describe('Live while a transcript is slow to read', () => {
  it('answers `unknown` for a slow or failing session alone, then serves the real state', async () => {
    const release = holdReads('sessSlow');
    failing.add('sessBroken');
    const [states, slowDetail, brokenDetail] = await Promise.all([list(), detail('sessSlow'), detail('sessBroken')]);
    expect(states).toEqual({ ...Object.fromEntries(IDS.map((id) => [id, 'idle'])), sessSlow: 'unknown', sessBroken: 'unknown' });
    expect([slowDetail, brokenDetail]).toEqual(['unknown', 'unknown']);

    release();
    failing.delete('sessBroken');
    await vi.waitFor(async () => expect(await listAndDetail('sessSlow')).toEqual(['idle', 'idle']));
    expect(await listAndDetail('sessBroken')).toEqual(['idle', 'idle']);
  });

  it('serves the last known state for a minute, then `unknown`, then the real one', async () => {
    expect(await listAndDetail('sessKnown')).toEqual(['idle', 'idle']);
    startTool('sessKnown');
    const release = holdReads('sessKnown');
    clockOffset += 50_000;
    expect(await listAndDetail('sessKnown')).toEqual(['idle', 'idle']);
    clockOffset += 20_000;
    expect(await listAndDetail('sessKnown')).toEqual(['unknown', 'unknown']);
    release();
    await vi.waitFor(async () => expect(await listAndDetail('sessKnown')).toEqual(['tool', 'tool']));
  });

  it('does not serve a state older than a minute because the read before it was long', async () => {
    startTool('sessLong');
    let release = holdReads('sessLong');
    clockOffset += 5_000;
    expect(await listAndDetail('sessLong')).toEqual(['unknown', 'unknown']);
    clockOffset += 20_000;
    release();
    await vi.waitFor(async () => expect(await listAndDetail('sessLong')).toEqual(['tool', 'tool']));

    finishTool('sessLong');
    release = holdReads('sessLong');
    clockOffset += 70_000;
    try {
      expect(await listAndDetail('sessLong')).toEqual(['unknown', 'unknown']);
    } finally {
      release();
    }
  });

  it('starts one read of a session however many list requests wait for it', async () => {
    startTool('sessTwice');
    const release = holdReads('sessTwice');
    clockOffset += 5_000;
    await Promise.all([list(), list()]);
    await list();
    expect(readsOf('sessTwice')).toHaveLength(1);
    release();
    await vi.waitFor(async () => expect((await list()).sessTwice).toBe('tool'));
  });

  it('does not read a session twice at once for the list and its detail', async () => {
    startTool('sessBoth');
    const release = holdReads('sessBoth');
    clockOffset += 5_000;
    try {
      await listAndDetail('sessBoth');
      expect(readsOf('sessBoth').filter((r) => r.running)).toHaveLength(1);
    } finally {
      release();
    }
  });

  it('gives each window its own last known state during a slow read, and pauses the reads of both', async () => {
    const both = async (): Promise<(string | undefined)[]> => {
      const answers = await Promise.all([list('?windowMin=15'), list('?windowMin=60')]);
      return answers.map((states) => states.sessWindows);
    };
    expect(await both()).toEqual(['idle', 'subagents']);
    startTool('sessWindows');
    const release = holdReads('sessWindows');
    clockOffset += 11_000;
    expect(await both()).toEqual(['idle', 'subagents']);
    clockOffset += 8_000;
    expect(await both()).toEqual(['idle', 'subagents']);
    release();
    await vi.waitFor(async () => expect(await both()).toEqual(['tool', 'tool']));

    finishTool('sessWindows');
    reads = [];
    clockOffset += 10_000;
    expect(await both()).toEqual(['tool', 'tool']);
    expect(await both()).toEqual(['tool', 'tool']);
    expect(readsOf('sessWindows')).toEqual([]);
    clockOffset += 61_000;
    await vi.waitFor(async () => expect(await both()).toEqual(['idle', 'subagents']));
  });
});

describe('Live after a slow read that failed', () => {
  // The read fails `tookMs` after `first` started it. Its request got an answer long before.
  async function failSlowly(id: string, tookMs: number, first: () => Promise<unknown>, joinLate?: () => Promise<unknown>) {
    startTool(id);
    const release = holdReads(id);
    failing.add(id);
    clockOffset += 5_000;
    await first();
    clockOffset += tookMs;
    await joinLate?.();
    expect(readsOf(id)).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(readsOf(id).some((r) => r.running)).toBe(false));
    failing.delete(id);
    reads = [];
  }

  it('pauses, then reads again after a minute at most', async () => {
    await failSlowly('sessLate', 30_000, list);
    clockOffset += 10_000;
    await list();
    await list();
    expect(readsOf('sessLate')).toEqual([]);
    clockOffset += 61_000;
    await vi.waitFor(async () => expect((await list()).sessLate).toBe('tool'));
  });

  it('pauses also when the read itself took longer than a minute', async () => {
    await failSlowly('sessLongFail', 70_000, list);
    await list();
    expect(readsOf('sessLongFail')).toEqual([]);
  });

  it('pauses for the whole duration of the read when a request joined it near its end', async () => {
    await failSlowly('sessJoined', 10_000, list, () => detail('sessJoined'));
    clockOffset += 10_000;
    await detail('sessJoined');
    expect(readsOf('sessJoined')).toEqual([]);
  });

  it.each([
    ['list', 'sessLogList', async (id: string) => (await list())[id], 'live state derivation failed'],
    ['detail', 'sessLogDetail', detail, 'live detail derivation failed'],
  ])('logs the failure although the %s has already answered', async (_name, id, ask, msg) => {
    startTool(id);
    const release = holdReads(id);
    failing.add(id);
    clockOffset += 5_000;
    expect(await ask(id)).toBe('unknown');
    expect(logged.filter((l) => l.sessionId === id)).toEqual([]);
    release();
    await vi.waitFor(() => expect(logged.filter((l) => l.sessionId === id)).toMatchObject([{ msg }]));
  });
});

describe('Live detail=full on a slow transcript', () => {
  it('waits for the real state', async () => {
    startTool('sessFull');
    const release = holdReads('sessFull');
    clockOffset += 5_000;
    const full = list('?detail=full');
    await sleep(900);
    release();
    expect((await full).sessFull).toBe('tool');
  });

  it('gives the real state again soon after a read that took seconds', async () => {
    startTool('sessFullAgain');
    const release = holdReads('sessFullAgain');
    clockOffset += 5_000;
    const first = list('?detail=full');
    await vi.waitFor(() => expect(readsOf('sessFullAgain')).toHaveLength(1));
    clockOffset += 3_000;
    release();
    expect((await first).sessFullAgain).toBe('tool');

    finishTool('sessFullAgain');
    clockOffset += 5_000;
    expect((await list('?detail=full')).sessFullAgain).toBe('idle');
  });
});
