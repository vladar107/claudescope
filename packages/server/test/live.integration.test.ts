import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { LiveCountResponse, LiveResponse, LiveSessionDetail } from '@claudescope/shared';
import { jsonl } from './helpers.js';

vi.mock('../src/db/duckdb.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/db/duckdb.js')>();
  return { ...mod, queryRows: vi.fn(mod.queryRows) };
});

const work = mkdtempSync(join(tmpdir(), 'claudescope-live-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
const grokDir = join(work, 'grok');
process.env.GROK_SESSIONS_DIR = grokDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const MIN = 60_000;

function sessionLines(id: string, tailText = 'all done'): unknown[] {
  const base = { sessionId: id, cwd: '/tmp/projLive', gitBranch: 'main', version: '2.1.0', isSidechain: false };
  const ts = (s: number) => new Date(Date.now() - 600_000 + s * 1000).toISOString();
  return [
    { ...base, type: 'user', uuid: `${id}-u1`, parentUuid: null, timestamp: ts(0), message: { role: 'user', content: `start ${id}` } },
    { ...base, type: 'assistant', uuid: `${id}-a1`, parentUuid: `${id}-u1`, timestamp: ts(5), message: { role: 'assistant', model: 'claude-opus-4-8', id: `${id}-m1`, content: [{ type: 'text', text: tailText }], usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
}

function writeSession(id: string, ageMs: number): string {
  const dir = join(projectsDir, 'enc-projLive');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, jsonl(sessionLines(id)));
  const t = new Date(Date.now() - ageMs);
  utimesSync(file, t, t);
  return file;
}

function writeGrokSession(id: string): void {
  const dir = join(grokDir, '%2Ftmp%2FprojLive', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'summary.json'),
    JSON.stringify({ info: { id, cwd: '/tmp/projLive' }, created_at: new Date().toISOString(), current_model_id: 'grok-4.5' }),
  );
  writeFileSync(
    join(dir, 'chat_history.jsonl'),
    jsonl([
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: '<user_query>\nhello grok\n</user_query>' }] },
      { type: 'assistant', content: 'hi there', model_id: 'grok-4.5' },
    ]),
  );
}

let app: FastifyInstance;
let reindex: typeof import('../src/data/indexing/index.js').reindex;
let closeConnection: () => Promise<void>;
let queryRows: ReturnType<typeof vi.fn>;
let loadSession: ReturnType<typeof vi.spyOn>;
let cacheFile: string;

beforeAll(async () => {
  writeSession('sessOld', 20 * MIN);
  writeSession('sessMid', 5 * MIN);
  writeSession('sessNew', 1 * MIN);
  cacheFile = writeSession('sessCache', 2 * MIN);
  writeGrokSession('grokLive');

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  ({ reindex } = await import('../src/data/indexing/index.js'));
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  queryRows = (await import('../src/db/duckdb.js')).queryRows as unknown as ReturnType<typeof vi.fn>;
  const { connectorById } = await import('../src/connectors/registry.js');
  loadSession = vi.spyOn(connectorById('claude-code'), 'loadSession');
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

const getLive = async (q = '') => (await app.inject({ method: 'GET', url: `/api/live${q}` })).json() as LiveResponse;
const getCount = async (q = '') =>
  (await app.inject({ method: 'GET', url: `/api/live/count${q}` })).json() as LiveCountResponse;
const loadsOf = (id: string): number =>
  loadSession.mock.calls.filter((c: unknown[]) => c[0] === id).length;

describe('GET /api/live', () => {
  it('excludes sessions older than the window, orders newest write first, and widens with windowMin', async () => {
    const live = await getLive('?windowMin=15');
    expect(live.windowMinutes).toBe(15);
    expect(live.sessions.map((s) => s.meta.id)).toEqual(['grokLive', 'sessNew', 'sessCache', 'sessMid']);

    const wide = await getLive('?windowMin=60');
    expect(wide.sessions.map((s) => s.meta.id)).toContain('sessOld');
    expect(wide.sessions.at(-1)?.meta.id).toBe('sessOld');
  });

  it('falls back to the default window for values outside the allowed set', async () => {
    const res = await getLive('?windowMin=999');
    expect(res.windowMinutes).toBe(15);
    expect(res.sessions.map((s) => s.meta.id)).not.toContain('sessOld');
    expect((await getCount('?windowMin=junk')).windowMinutes).toBe(15);
  });

  it('keeps a figure absent exactly when the agent cannot record it', async () => {
    const { hasPromptSizedUsage } = await import('../src/data/agents/capabilities.js');
    const s = (await getLive()).sessions[0]!;
    expect(s.meta.contextTokens !== undefined).toBe(hasPromptSizedUsage(s.meta.connectorId));
  });

  it('reports no context for an agent without prompt-sized usage', async () => {
    const { usageGranularity } = await import('../src/data/agents/capabilities.js');
    const grok = (await getLive()).sessions.find((x) => x.meta.id === 'grokLive')!;
    expect(grok.meta.connectorId).toBe('grok');
    expect(grok.meta.contextTokens).toBeUndefined();
    expect(grok.usageGranularity).toBe(usageGranularity('grok'));
  });

  it('reuses the derived result while files are unchanged and re-derives on append without a reindex', async () => {
    const first = (await getLive()).sessions.find((s) => s.meta.id === 'sessCache')!;
    expect(first.state).toBe('idle');
    const loads = loadsOf('sessCache');
    await getLive();
    expect(loadsOf('sessCache')).toBe(loads);

    const realNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow + 45_000);
    try {
      await getLive();
    } finally {
      clock.mockRestore();
    }
    expect(loadsOf('sessCache')).toBe(loads);

    appendFileSync(
      cacheFile,
      jsonl([
        {
          sessionId: 'sessCache', cwd: '/tmp/projLive', isSidechain: false, type: 'assistant', uuid: 'sessCache-a2',
          parentUuid: 'sessCache-a1', timestamp: new Date().toISOString(),
          message: { role: 'assistant', model: 'claude-opus-4-8', id: 'sessCache-m2', content: [{ type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'sleep 9' } }], usage: { input_tokens: 1, output_tokens: 1 } },
        },
      ]),
    );
    const pastFloor = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_100);
    let after: LiveResponse['sessions'][number];
    try {
      after = (await getLive()).sessions.find((s) => s.meta.id === 'sessCache')!;
    } finally {
      pastFloor.mockRestore();
    }
    expect(after.state).toBe('tool');
    expect(after.openTool?.name).toBe('Bash');
    expect(loadsOf('sessCache')).toBe(loads + 1);
  });
});

describe('live snapshot', () => {
  it('serves from memory when nothing changed', async () => {
    await getLive();
    queryRows.mockClear();
    await getLive();
    expect(queryRows).not.toHaveBeenCalled();
  });

  it('serves a fast refresh immediately but never waits past the timeout on a slow one', async () => {
    writeSession('sessFast', 10_000);
    await reindex();
    const fast = await getLive();
    expect(fast.sessions.map((s) => s.meta.id)).toContain('sessFast');

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = queryRows.getMockImplementation()!;
    writeSession('sessSlow', 10_000);
    await reindex();
    queryRows.mockImplementationOnce(async (...args: unknown[]) => {
      await gate;
      return original(...args);
    });
    const started = Date.now();
    const stale = await getLive();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(stale.sessions.map((s) => s.meta.id)).not.toContain('sessSlow');

    release();
    await vi.waitFor(async () => {
      expect((await getLive()).sessions.map((s) => s.meta.id)).toContain('sessSlow');
    });
  });
});

describe('GET /api/live/count', () => {
  it('agrees with /api/live and never loads a transcript', async () => {
    loadSession.mockClear();
    const count = await getCount();
    expect(loadSession).not.toHaveBeenCalled();
    expect(count.count).toBe((await getLive()).sessions.length);
  });
});

const appendText = (file: string, id: string, n: number, text: string): void =>
  appendFileSync(
    file,
    jsonl([
      {
        sessionId: id, cwd: '/tmp/projLive', isSidechain: false, type: 'assistant', uuid: `${id}-x${n}`,
        parentUuid: n === 1 ? `${id}-a1` : `${id}-x${n - 1}`, timestamp: new Date().toISOString(),
        message: { role: 'assistant', model: 'claude-opus-4-8', id: `${id}-mx${n}`, content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } },
      },
    ]),
  );

const atOffset = async <T>(offsetMs: number, fn: () => Promise<T>, base = Date.now()): Promise<T> => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(base + offsetMs);
  try {
    return await fn();
  } finally {
    clock.mockRestore();
  }
};

describe('live revalidation', () => {
  it('answers 304 to a matching If-None-Match and a fresh ETag once a transcript changes', async () => {
    const first = await app.inject({ method: 'GET', url: '/api/live' });
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^W\/"[0-9a-f]{40}"$/);
    expect(first.headers['cache-control']).toBe('no-cache');

    const same = await app.inject({ method: 'GET', url: '/api/live', headers: { 'if-none-match': etag } });
    expect(same.statusCode).toBe(304);
    expect(same.body).toBe('');

    appendText(join(projectsDir, 'enc-projLive', 'sessNew.jsonl'), 'sessNew', 1, 'a brand new reply');
    const changed = await atOffset(1_100, () =>
      app.inject({ method: 'GET', url: '/api/live', headers: { 'if-none-match': etag } }),
    );
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(etag);
    expect((changed.json() as LiveResponse).sessions.find((s) => s.meta.id === 'sessNew')?.lastText).toBe(
      'a brand new reply',
    );
  });

  it('re-derives a session at most once per second even when its fingerprint keeps changing', async () => {
    const file = join(projectsDir, 'enc-projLive', 'sessMid.jsonl');
    await getLive();
    const loads = loadsOf('sessMid');
    const base = Date.now();
    appendText(file, 'sessMid', 1, 'one');
    await atOffset(1_500, getLive, base);
    expect(loadsOf('sessMid')).toBe(loads + 1);
    appendText(file, 'sessMid', 2, 'two');
    const within = await atOffset(1_600, getLive, base);
    expect(loadsOf('sessMid')).toBe(loads + 1);
    expect(within.sessions.find((s) => s.meta.id === 'sessMid')?.lastText).toBe('one');
  });
});

describe('live while a file is loaded', () => {
  // No request comes before the one under test, so the first snapshot that could hold the session is built then.
  it.each(['between the writes of the load', 'after the load failed'])('keeps the session of a file that got added lines, asked %s', async (when) => {
    const id = when.startsWith('between') ? 'sessLoading' : 'sessFailing';
    const expectLive = async (): Promise<void> => {
      // A slow refresh of the snapshot answers with the one before, which does not have the session yet.
      await vi.waitFor(async () => expect((await getLive()).sessions.map((s) => s.meta.id)).toContain(id));
      expect((await getCount()).count).toBe((await getLive()).sessions.length);
    };
    const file = writeSession(id, 10_000);
    await reindex();
    appendText(file, id, 1, 'more');

    const { DuckDBConnection } = await import('@duckdb/node-api');
    const run = DuckDBConnection.prototype.run;
    const writes: string[] = [];
    let missing: unknown;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = vi.spyOn(DuckDBConnection.prototype, 'run').mockImplementation(async function (this: InstanceType<typeof DuckDBConnection>, sql, ...rest) {
      const statement = String(sql).trim();
      if (/^(INSERT INTO|DELETE FROM) events\b/.test(statement)) {
        writes.push(statement.split(' ', 1)[0]!);
        if (id === 'sessFailing') throw new Error('injected write failure');
        // Thrown here, it would only count as a failed load.
        await expectLive().catch((err: unknown) => { missing = err; });
      }
      return run.call(this, sql, ...rest);
    });
    try {
      expect(await reindex()).toMatchObject(id === 'sessFailing' ? { reindexed: 0, failed: 1 } : { reindexed: 1, failed: 0 });
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    if (missing) throw missing;
    // A full load would delete the old events first.
    expect(writes).toEqual(['INSERT']);
    await expectLive();
  });
});

describe('live finished', () => {
  it('lists a session written 30 minutes ago from stats alone, outside the window and absent from the 60 minute one', async () => {
    writeSession('sessFin', 30 * MIN);
    await reindex();
    await vi.waitFor(async () => {
      expect((await getLive('?windowMin=15')).finished.map((f) => f.meta.id)).toContain('sessFin');
    });
    loadSession.mockClear();
    const live = await getLive('?windowMin=15');
    expect(loadSession).not.toHaveBeenCalled();
    expect(live.sessions.map((s) => s.meta.id)).not.toContain('sessFin');
    const ids = live.finished.map((f) => f.meta.id);
    expect(ids.indexOf('sessOld')).toBeLessThan(ids.indexOf('sessFin'));
    expect(live.finished.every((f) => f.lastWriteMs < Date.now() - 15 * MIN)).toBe(true);

    const wide = await getLive('?windowMin=60');
    expect(wide.finished).toEqual([]);
  });
});

describe('live runs and tool errors', () => {
  it('reaches the response for a Claude Code session with a subagent file', async () => {
    const dir = join(projectsDir, 'enc-projLive');
    const id = 'sessRuns';
    const t = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const base = { sessionId: id, cwd: '/tmp/projLive', version: '2.1.0' };
    writeFileSync(
      join(dir, `${id}.jsonl`),
      jsonl([
        { ...base, isSidechain: false, type: 'user', uuid: 'r-u1', parentUuid: null, timestamp: t(30), message: { role: 'user', content: 'go' } },
        { ...base, isSidechain: false, type: 'assistant', uuid: 'r-a1', parentUuid: 'r-u1', timestamp: t(25), message: { role: 'assistant', model: 'claude-opus-4-8', id: 'r-m1', content: [{ type: 'tool_use', id: 'toolu_bad', name: 'Bash', input: { command: 'false' } }, { type: 'tool_use', id: 'toolu_sp', name: 'Task', input: { description: 'dig', subagent_type: 'Explore' } }], usage: { input_tokens: 1, output_tokens: 1 } } },
        { ...base, isSidechain: false, type: 'user', uuid: 'r-u2', parentUuid: 'r-a1', timestamp: t(20), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bad', is_error: true, content: 'exit 1' }] } },
      ]),
    );
    const subDir = join(dir, id, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const sub = { ...base, isSidechain: true, agentId: 'r1' };
    writeFileSync(
      join(subDir, 'agent-r1.jsonl'),
      jsonl([
        { ...sub, type: 'user', uuid: 'rs-u1', parentUuid: null, timestamp: t(15), message: { role: 'user', content: 'dig' } },
        { ...sub, type: 'assistant', uuid: 'rs-a1', parentUuid: 'rs-u1', timestamp: t(5), message: { role: 'assistant', model: 'claude-opus-4-8', id: 'rs-m1', content: [{ type: 'tool_use', id: 'toolu_g', name: 'Grep', input: { pattern: 'x' } }], usage: { input_tokens: 1, output_tokens: 1 } } },
      ]),
    );
    writeFileSync(
      join(subDir, 'agent-r1.meta.json'),
      JSON.stringify({ agentType: 'Explore', description: 'dig', toolUseId: 'toolu_sp' }),
    );
    await reindex();
    await vi.waitFor(async () => {
      expect((await getLive()).sessions.map((s) => s.meta.id)).toContain('sessRuns');
    });
    const s = (await getLive()).sessions.find((x) => x.meta.id === id)!;
    expect(s.toolErrors).toBe(1);
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]).toMatchObject({ agentId: 'r1', agentType: 'Explore', active: true, state: 'tool' });
    expect(s.runs[0]!.openTool?.name).toBe('Grep');
    expect(s.subagents).toEqual({ running: 1, done: 0 });
  });

  it('shows a run that has just handed back its report as done, in the list and on its page', async () => {
    const dir = join(projectsDir, 'enc-projLive');
    const id = 'sessHandback';
    const t = (s: number) => new Date(Date.now() - s * 1000).toISOString();
    const base = { sessionId: id, cwd: '/tmp/projLive', version: '2.1.0' };
    const reply = (msgId: string, block: unknown) => ({
      role: 'assistant', model: 'claude-opus-4-8', id: msgId, content: [block], usage: { input_tokens: 1, output_tokens: 1 },
    });
    const result = (toolId: string, content: string) => ({
      role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content }],
    });
    writeFileSync(
      join(dir, `${id}.jsonl`),
      jsonl([
        { ...base, isSidechain: false, type: 'user', uuid: 'h-u1', parentUuid: null, timestamp: t(30), message: { role: 'user', content: 'go' } },
        { ...base, isSidechain: false, type: 'assistant', uuid: 'h-a1', parentUuid: 'h-u1', timestamp: t(25), message: reply('h-m1', { type: 'tool_use', id: 'toolu_h', name: 'Agent', input: { description: 'dig', prompt: 'p', run_in_background: true } }) },
        { ...base, isSidechain: false, type: 'user', uuid: 'h-u2', parentUuid: 'h-a1', timestamp: t(24), message: result('toolu_h', 'Async agent launched successfully.') },
        { ...base, isSidechain: false, type: 'assistant', uuid: 'h-a2', parentUuid: 'h-u2', timestamp: t(23), message: reply('h-m2', { type: 'text', text: 'Started it.' }) },
        {
          ...base, isSidechain: false, type: 'user', uuid: 'h-u3', parentUuid: 'h-a2', timestamp: t(3), isMeta: true,
          message: {
            role: 'user',
            content:
              'Another Claude session sent a message:\n<agent-message from="h1">\n' +
              '[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n' +
              '  found it\n</agent-message>\n\nThat "other Claude session" is an agent of this session.',
          },
        },
      ]),
    );
    const subDir = join(dir, id, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const sub = { ...base, isSidechain: true, agentId: 'h1' };
    writeFileSync(
      join(subDir, 'agent-h1.jsonl'),
      jsonl([
        { ...sub, type: 'user', uuid: 'hs-u1', parentUuid: null, timestamp: t(20), message: { role: 'user', content: 'p' } },
        { ...sub, type: 'assistant', uuid: 'hs-a1', parentUuid: 'hs-u1', timestamp: t(5), message: reply('hs-m1', { type: 'tool_use', id: 'toolu_hb', name: 'SubagentHandback', input: { message: 'found it' } }) },
        { ...sub, type: 'user', uuid: 'hs-u2', parentUuid: 'hs-a1', timestamp: t(4), message: result('toolu_hb', '{"success":true,"message":"Report delivered to your caller."}') },
      ]),
    );
    writeFileSync(
      join(subDir, 'agent-h1.meta.json'),
      JSON.stringify({ agentType: 'Explore', description: 'dig', toolUseId: 'toolu_h' }),
    );
    await reindex();
    await vi.waitFor(async () => {
      expect((await getLive()).sessions.map((s) => s.meta.id)).toContain(id);
    });
    const listed = (await getLive()).sessions.find((s) => s.meta.id === id)!;
    expect(listed.subagents).toEqual({ running: 0, done: 1 });
    const detail = (await app.inject({ method: 'GET', url: `/api/live/${id}` })).json() as LiveSessionDetail;
    expect(detail.session.subagents).toEqual({ running: 0, done: 1 });
    expect(detail.messages.filter((m) => m.kind === 'result')).toEqual([
      expect.objectContaining({ from: 'h1', to: 'main', text: 'found it', anchorUuid: 'h-u3' }),
    ]);
  });
});

describe('live cap', () => {
  it('returns at most 20 sessions and reports the rest as truncated', async () => {
    for (let i = 0; i < 20; i++) writeSession(`sessBulk${i}`, 30_000);
    await reindex();
    await vi.waitFor(async () => expect((await getLive()).sessions).toHaveLength(20));
    const [live, count] = [await getLive(), await getCount()];
    expect(live.sessions).toHaveLength(20);
    expect(live.truncated).toBe(count.count - 20);
    expect(live.truncated).toBeGreaterThan(0);
  });
});

describe('GET /api/live/:sessionId', () => {
  const getDetail = (id: string) => app.inject({ method: 'GET', url: `/api/live/${id}` });

  it('returns the session with spawn and result edges for a Claude Code subagent', async () => {
    const res = await getDetail('sessRuns');
    expect(res.statusCode).toBe(200);
    const body = res.json() as LiveSessionDetail;
    expect(body.messageSignal).toBe('mid-run');
    expect(body.session.meta.id).toBe('sessRuns');
    expect(body.session.runs.map((r) => r.agentId)).toEqual(['r1']);
    expect(body.messages.map((m) => [m.kind, m.from, m.to])).toEqual([['spawn', 'main', 'r1']]);
    expect(body.messages[0]!.anchorUuid).toBe('r-a1');
  });

  it('adds a result edge once the subagent has finished', async () => {
    const dir = join(projectsDir, 'enc-projLive');
    const id = 'sessDone';
    const t = (sec: number) => new Date(Date.now() - sec * 1000).toISOString();
    const base = { sessionId: id, cwd: '/tmp/projLive', version: '2.1.0' };
    const msg = (role: string, content: unknown) => ({ role, content });
    writeFileSync(
      join(dir, `${id}.jsonl`),
      jsonl([
        { ...base, isSidechain: false, type: 'user', uuid: 'd-u1', parentUuid: null, timestamp: t(300), message: msg('user', 'go') },
        { ...base, isSidechain: false, type: 'assistant', uuid: 'd-a1', parentUuid: 'd-u1', timestamp: t(290), message: { ...msg('assistant', [{ type: 'tool_use', id: 'toolu_d', name: 'Agent', input: { description: 'dig', prompt: 'find it' } }]), model: 'claude-opus-4-8', id: 'd-m1', usage: { input_tokens: 1, output_tokens: 1 } } },
        { ...base, isSidechain: false, type: 'user', uuid: 'd-u2', parentUuid: 'd-a1', timestamp: t(200), message: msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_d', content: 'found it' }]) },
      ]),
    );
    const subDir = join(dir, id, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const sub = { ...base, isSidechain: true, agentId: 'd1' };
    writeFileSync(
      join(subDir, 'agent-d1.jsonl'),
      jsonl([
        { ...sub, type: 'user', uuid: 'ds-u1', parentUuid: null, timestamp: t(280), message: msg('user', 'find it') },
        { ...sub, type: 'assistant', uuid: 'ds-a1', parentUuid: 'ds-u1', timestamp: t(210), message: { ...msg('assistant', [{ type: 'text', text: 'found it' }]), model: 'claude-opus-4-8', id: 'ds-m1', usage: { input_tokens: 1, output_tokens: 1 } } },
      ]),
    );
    writeFileSync(join(subDir, 'agent-d1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'dig', toolUseId: 'toolu_d' }));
    await reindex();
    const body = (await getDetail(id)).json() as LiveSessionDetail;
    expect(body.messages.map((m) => [m.kind, m.from, m.to])).toEqual([
      ['spawn', 'main', 'd1'],
      ['result', 'd1', 'main'],
    ]);
    expect(body.messages[0]!.text).toBe('find it');
  });

  it('answers 404 for an unknown id', async () => {
    const res = await getDetail('nope');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Session not found' });
  });

  it('works for a session outside the live window', async () => {
    const body = (await getDetail('sessOld')).json() as LiveSessionDetail;
    expect(body.session.meta.id).toBe('sessOld');
    expect(body.messages).toEqual([]);
  });

  it('answers 304 to a matching If-None-Match', async () => {
    const first = await getDetail('sessRuns');
    const etag = String(first.headers.etag);
    const again = await app.inject({ method: 'GET', url: '/api/live/sessRuns', headers: { 'if-none-match': etag } });
    expect(again.statusCode).toBe(304);
  });

  it('does not re-query the index or re-parse a finished old session with runs on repeat polls', async () => {
    const dir = join(projectsDir, 'enc-projLive');
    const id = 'sessAncient';
    const old = new Date(Date.now() - 24 * 60 * MIN);
    const t = (sec: number) => new Date(old.getTime() + sec * 1000).toISOString();
    const base = { sessionId: id, cwd: '/tmp/projLive', version: '2.1.0' };
    const msg = (role: string, content: unknown) => ({ role, content });
    const main = join(dir, `${id}.jsonl`);
    writeFileSync(
      main,
      jsonl([
        { ...base, isSidechain: false, type: 'user', uuid: 'x-u1', parentUuid: null, timestamp: t(0), message: msg('user', 'go') },
        { ...base, isSidechain: false, type: 'assistant', uuid: 'x-a1', parentUuid: 'x-u1', timestamp: t(5), message: { ...msg('assistant', [{ type: 'tool_use', id: 'toolu_x', name: 'Agent', input: { description: 'dig', prompt: 'find it' } }]), model: 'claude-opus-4-8', id: 'x-m1', usage: { input_tokens: 1, output_tokens: 1 } } },
        { ...base, isSidechain: false, type: 'user', uuid: 'x-u2', parentUuid: 'x-a1', timestamp: t(60), message: msg('user', [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'found it' }]) },
      ]),
    );
    const subDir = join(dir, id, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const sub = { ...base, isSidechain: true, agentId: 'x1' };
    const subFile = join(subDir, 'agent-x1.jsonl');
    writeFileSync(
      subFile,
      jsonl([
        { ...sub, type: 'user', uuid: 'xs-u1', parentUuid: null, timestamp: t(10), message: msg('user', 'find it') },
        { ...sub, type: 'assistant', uuid: 'xs-a1', parentUuid: 'xs-u1', timestamp: t(50), message: { ...msg('assistant', [{ type: 'text', text: 'found it' }]), model: 'claude-opus-4-8', id: 'xs-m1', usage: { input_tokens: 1, output_tokens: 1 } } },
      ]),
    );
    const metaFile = join(subDir, 'agent-x1.meta.json');
    writeFileSync(metaFile, JSON.stringify({ agentType: 'Explore', description: 'dig', toolUseId: 'toolu_x' }));
    for (const f of [main, subFile, metaFile]) utimesSync(f, old, old);
    await reindex();

    expect(((await getDetail(id)).json() as LiveSessionDetail).messages.map((m) => m.kind)).toEqual(['spawn', 'result']);
    queryRows.mockClear();
    const loads = loadsOf(id);
    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 40_000);
    try {
      await getDetail(id);
    } finally {
      later.mockRestore();
    }
    expect(queryRows).not.toHaveBeenCalled();
    expect(loadsOf(id)).toBe(loads);
  });
});

describe('live activity, compactions and cost', () => {
  const dir = join(projectsDir, 'enc-projLive');
  const t = (secsAgo: number) => new Date(Date.now() - secsAgo * 1000).toISOString();
  const usage = (output: number) => ({ input_tokens: 1_000_000, output_tokens: output });

  it('trims a cached run-less session activity to the request clock without a re-derive', async () => {
    writeSession('sessAct', 0);
    await reindex();
    await vi.waitFor(async () => {
      expect((await getLive('?windowMin=60')).sessions.map((s) => s.meta.id)).toContain('sessAct');
    });
    const find = async (q: string) => (await getLive(q)).sessions.find((s) => s.meta.id === 'sessAct')!;
    expect((await find('?windowMin=60')).activity!.length).toBeGreaterThan(0);
    const loads = loadsOf('sessAct');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * MIN);
    try {
      expect((await find('?windowMin=60')).activity).toEqual([]);
    } finally {
      clock.mockRestore();
    }
    expect(loadsOf('sessAct')).toBe(loads);
  });

  it('prices one canonical row per billed call and reports compactions, on list and detail', async () => {
    const id = 'sessCost';
    const [usageA, usageB] = [t(100), t(99)];
    const base = { sessionId: id, cwd: '/tmp/projLive', version: '2.1.0', isSidechain: false };
    const asst = (uuid: string, parent: string, ts: string, output: number) => ({
      ...base, type: 'assistant', uuid, parentUuid: parent, timestamp: ts,
      message: { role: 'assistant', model: 'claude-opus-4-8', id: 'c-m1', content: [{ type: 'text', text: uuid }], usage: usage(output) },
    });
    writeFileSync(
      join(dir, `${id}.jsonl`),
      jsonl([
        { ...base, type: 'user', uuid: 'c-u1', parentUuid: null, timestamp: t(200), message: { role: 'user', content: 'go' } },
        { ...base, type: 'system', subtype: 'compact_boundary', uuid: 'c-b1', parentUuid: null, timestamp: t(150), content: 'Conversation compacted', compactMetadata: { trigger: 'auto', preTokens: 77_000, postTokens: 5_000 } },
        asst('c-a1', 'c-u1', usageA, 100),
        asst('c-a2', 'c-a1', usageB, 200),
      ]),
    );
    await reindex();
    await vi.waitFor(async () => {
      expect((await getLive()).sessions.map((s) => s.meta.id)).toContain(id);
    });
    const s = (await getLive()).sessions.find((x) => x.meta.id === id)!;
    const total = s.costMinutes!.reduce((n, b) => n + b.costUsd, 0);
    expect(total).toBeCloseTo(5.005, 6);
    const usageMinutes = [usageA, usageB].map((iso) => Math.floor(Date.parse(iso) / 60_000));
    expect(s.costMinutes!.every((b) => usageMinutes.includes(b.minute))).toBe(true);
    expect(s.compactions).toEqual([expect.objectContaining({ preTokens: 77_000 })]);
    const detail = (await app.inject({ method: 'GET', url: `/api/live/${id}` })).json() as LiveSessionDetail;
    expect(detail.session.costMinutes).toEqual(s.costMinutes);
    expect(detail.session.compactions).toEqual(s.compactions);
  });

  it('omits cost for an agent without per-response usage', async () => {
    const { toLiveSession } = await import('../src/data/live/sessions.js');
    const meta = { id: 'x', connectorId: 'copilot' } as Parameters<typeof toLiveSession>[0];
    const s = toLiveSession(meta, 0, { state: 'idle', subagents: { running: 0, done: 0 }, runs: [], activity: [] }, Date.now(), [
      { minute: 1, costUsd: 1 },
    ]);
    expect(s.costMinutes).toBeUndefined();
  });

  it('keeps cost minutes for Antigravity, which records usage per response', async () => {
    const { toLiveSession } = await import('../src/data/live/sessions.js');
    const meta = { id: 'x', connectorId: 'antigravity' } as Parameters<typeof toLiveSession>[0];
    const nowMs = Date.now();
    const minute = Math.floor(nowMs / 60_000);
    const s = toLiveSession(meta, 0, { state: 'idle', subagents: { running: 0, done: 0 }, runs: [], activity: [] }, nowMs, [
      { minute, costUsd: 1 },
    ]);
    expect(s.usageGranularity).toBe('per-response');
    expect(s.costMinutes).toEqual([{ minute, costUsd: 1 }]);
  });
});

describe('live detail=full', () => {
  it('serves full text to detail=full and the capped form to default requests on either side of it', async () => {
    const id = 'sessFull';
    const text = '  first line\nsecond line\n\n' + 'y'.repeat(5000) + '\n';
    const command = 'z'.repeat(5000);
    const base = { sessionId: id, cwd: '/tmp/projLive', version: '2.1.0', isSidechain: false };
    const t = (secsAgo: number) => new Date(Date.now() - secsAgo * 1000).toISOString();
    writeFileSync(
      join(projectsDir, 'enc-projLive', `${id}.jsonl`),
      jsonl([
        { ...base, type: 'user', uuid: 'f-u1', parentUuid: null, timestamp: t(20), message: { role: 'user', content: 'go' } },
        { ...base, type: 'assistant', uuid: 'f-a1', parentUuid: 'f-u1', timestamp: t(10), message: { role: 'assistant', model: 'claude-opus-4-8', id: 'f-m1', content: [{ type: 'text', text }, { type: 'tool_use', id: 'toolu_f', name: 'Bash', input: { command } }], usage: { input_tokens: 1, output_tokens: 1 } } },
      ]),
    );
    await reindex();
    await vi.waitFor(async () => {
      expect((await getLive()).sessions.map((s) => s.meta.id)).toContain(id);
    });
    const find = async (q: string) => (await getLive(q)).sessions.find((s) => s.meta.id === id)!;
    const collapsed = `${text.replace(/\s+/g, ' ').trim().slice(0, 200)}…`;

    const before = await find('');
    expect(before.lastText).toBe(collapsed);
    expect(before.openTool?.input).toEqual({ command: `${'z'.repeat(200)}…` });

    const full = await find('?detail=full');
    expect(full.lastText).toBe(`${text.trim().slice(0, 4000)}…`);
    expect(full.lastText).toContain('first line\nsecond line\n\n');
    expect(full.openTool?.input).toEqual({ command: `${'z'.repeat(4000)}…` });

    const after = await find('');
    expect(after.lastText).toBe(collapsed);
    expect(after.openTool?.input).toEqual({ command: `${'z'.repeat(200)}…` });
    expect((await find('?detail=bogus')).lastText).toBe(collapsed);
  });
});
