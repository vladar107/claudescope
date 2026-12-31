import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AnalyticsResponse, DigestResponse, SearchResponse, SessionMeta, ToolUsageResponse } from '@claudescope/shared';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { jsonl } from './helpers.js';
import { mirrorRoot, sandboxEnv, writeMirrorMachine } from './mirror-fixture.js';

const daemonPort = vi.hoisted(() => ({ value: 0 }));
vi.mock('../src/daemon.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/daemon.js')>()),
  ensureDaemon: vi.fn(async () => ({ port: daemonPort.value })),
}));

const box = sandboxEnv('claudescope-machine-cli-');
delete process.env.CLAUDESCOPE_MACHINE_NAME;

const { reindex } = await import('../src/data/indexing/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { saveSettings } = await import('../src/settings.js');
const { localMachine } = await import('../src/machine.js');
const { ApiClient } = await import('../src/agent/api-client.js');
const { createMcpServer } = await import('../src/agent/mcp.js');
const query = await import('../src/agent/query.js');
const cli = await import('../src/cli.js');

const REMOTE = randomUUID();
const CWD = '/tmp/machcli';
const MEMORY_TITLE = 'machine-cli-fact';
const MEMORY_SKIPPED = /agent memory was not searched/i;

function writeSession(root: string, id: string, model: string, tool: string): void {
  const dir = join(root, CWD.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const base = { sessionId: id, cwd: CWD, isSidechain: false };
  writeFileSync(
    join(dir, `${id}.jsonl`),
    jsonl([
      { type: 'ai-title', sessionId: id, aiTitle: `Title ${id}` },
      { ...base, type: 'user', uuid: `${id}-u1`, parentUuid: null, timestamp: '2026-06-01T09:00:00.000Z', message: { role: 'user', content: `start ${id}` } },
      {
        ...base,
        type: 'assistant',
        uuid: `${id}-a1`,
        parentUuid: `${id}-u1`,
        timestamp: '2026-06-01T09:00:05.000Z',
        message: {
          id: `msg-${id}`,
          role: 'assistant',
          model,
          content: [{ type: 'tool_use', id: `${id}-t1`, name: tool, input: { pattern: 'x' } }],
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      },
    ]),
  );
}

function writeMemoryFact(root: string): void {
  const dir = join(root, CWD.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'fact.md'), `---\nname: ${MEMORY_TITLE}\n---\n\nstart here\n`);
}

let app: FastifyInstance;
let client: InstanceType<typeof ApiClient>;
let mcp: Client;
let baseUrl: string;

class NoMachines extends ApiClient {
  override async machines(): Promise<never> {
    throw new Error('machines down');
  }
}

async function connectMcp(api: InstanceType<typeof ApiClient>): Promise<Client> {
  const server = createMcpServer({ resolveClient: async () => api });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([c.connect(ct), server.connect(st)]);
  return c;
}

beforeAll(async () => {
  saveSettings({ machineName: 'desk' });
  writeSession(box.localRoots['claude-code'], 'loc-a', 'claude-opus-4-8', 'Bash');
  writeMemoryFact(box.localRoots['claude-code']);
  writeMirrorMachine(box.mirrorDir, REMOTE, { id: REMOTE, name: 'Laptop' });
  writeSession(mirrorRoot(box.mirrorDir, REMOTE, 'claude-code'), 'rem-a', 'claude-sonnet-4-5', 'Grep');

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  daemonPort.value = typeof addr === 'object' && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${daemonPort.value}`;
  client = new ApiClient(baseUrl);
  mcp = await connectMcp(client);
});

afterAll(async () => {
  await mcp?.close();
  await app?.close();
  await closeConnection();
  rmSync(box.work, { recursive: true, force: true });
});

async function callTool(
  name: string,
  args: Record<string, unknown>,
  via: Client = mcp,
): Promise<{ text: string; isError: boolean }> {
  const res = (await via.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return { text: res.content.map((c) => c.text).join('\n'), isError: res.isError === true };
}

describe('CLI --machine', () => {
  it('sessions narrows by a name in any case, and by the id', async () => {
    const byName = JSON.parse(await query.querySessions(client, { machine: 'laptop', json: true })) as SessionMeta[];
    expect(byName.map((s) => s.id)).toEqual(['rem-a']);
    const byId = JSON.parse(await query.querySessions(client, { machine: localMachine().id, json: true })) as SessionMeta[];
    expect(byId.map((s) => s.id)).toEqual(['loc-a']);
  });

  it('analytics narrows token grouping and tool counts', async () => {
    const models = JSON.parse(
      await query.queryAnalytics(client, { groupBy: 'model', machine: 'Laptop', timeZone: 'UTC', json: true }),
    ) as AnalyticsResponse;
    expect(models.rows.map((r) => r.key)).toEqual(['claude-sonnet-4-5']);
    const tools = JSON.parse(
      await query.queryAnalytics(client, { groupBy: 'tool', machine: 'desk', timeZone: 'UTC', json: true }),
    ) as ToolUsageResponse;
    expect(tools.rows.map((r) => r.tool)).toEqual(['Bash']);
  });

  it('digest narrows to one machine', async () => {
    const range = { from: '2026-06-01', to: '2026-06-01', timeZone: 'UTC', json: true };
    const digest = JSON.parse(await query.queryDigest(client, { ...range, machine: 'laptop' })) as DigestResponse;
    expect(digest.totals.sessions).toBe(1);
    expect(digest.models.map((r) => r.key)).toEqual(['claude-sonnet-4-5']);
  });

  it('rejects an unknown name with the known machines, even with --json', async () => {
    await expect(query.querySessions(client, { machine: 'tower', json: true })).rejects.toThrow(
      `known machines: "desk" (${localMachine().id}), "Laptop" (${REMOTE})`,
    );
  });
});

describe('MCP machine', () => {
  it('list_sessions names each row\'s machine once two are known', async () => {
    const { text } = await callTool('list_sessions', {});
    expect(text).toMatch(/- loc-a .*\n.* · on desk/);
    expect(text).toMatch(/- rem-a .*\n.* · on Laptop/);
  });

  it('list_sessions narrows by machine name; a blank one is no filter', async () => {
    const { text } = await callTool('list_sessions', { machine: 'DESK' });
    expect(text).toContain('loc-a');
    expect(text).not.toContain('rem-a');
    const blank = await callTool('list_sessions', { machine: ' ' });
    expect(blank.text).toContain('loc-a');
    expect(blank.text).toContain('rem-a');
  });

  it('get_analytics narrows token grouping and tool counts', async () => {
    const models = await callTool('get_analytics', { groupBy: 'model', machine: 'laptop', timeZone: 'UTC' });
    expect(models.text).toContain('claude-sonnet-4-5');
    expect(models.text).not.toContain('claude-opus-4-8');
    const tools = await callTool('get_analytics', { groupBy: 'tool', machine: REMOTE, timeZone: 'UTC' });
    expect(tools.text).toContain('Grep');
    expect(tools.text).not.toContain('Bash');
  });

  it('an unknown machine is a tool error, with the synced names framed as recorded data', async () => {
    const res = await callTool('list_sessions', { machine: randomUUID() });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Unknown machine');
    expect(res.text).toMatch(/Unknown machine "[^"]+"; known machines:\n.*\n\n----- begin recorded transcript -----\n.*"Laptop"/);
  });

  it('a failing machine list costs an unfiltered list_sessions only its suffix', async () => {
    const broken = await connectMcp(new NoMachines(baseUrl));
    try {
      const plain = await callTool('list_sessions', {}, broken);
      expect(plain.isError).toBe(false);
      expect(plain.text).toContain('rem-a');
      expect(plain.text).not.toContain(' · on ');
      expect((await callTool('list_sessions', { machine: 'desk' }, broken)).isError).toBe(true);
      const analytics = await callTool('get_analytics', { machine: 'desk' }, broken);
      expect(analytics.isError).toBe(true);
      expect(analytics.text).not.toContain('begin recorded transcript');
    } finally {
      await broken.close();
    }
  });
});

const MODES: [string, boolean][] = [
  ['ranked', false],
  ['literal', true],
];

describe('CLI search --machine', () => {
  const searchJson = async (args: Omit<Parameters<typeof query.querySearch>[1], 'query' | 'json'>): Promise<SearchResponse> =>
    JSON.parse(await query.querySearch(client, { query: 'start', json: true, ...args })) as SearchResponse;
  const sessionIds = (res: SearchResponse): string[] => res.sessions.map((h) => h.sessionId).sort();

  it.each(MODES)('narrows by a name and an id in any case (%s)', async (_label, literal) => {
    expect(sessionIds(await searchJson({ literal }))).toEqual(['loc-a', 'rem-a']);
    expect(sessionIds(await searchJson({ literal, machine: 'laptop' }))).toEqual(['rem-a']);
    expect(sessionIds(await searchJson({ literal, machine: REMOTE.toUpperCase() }))).toEqual(['rem-a']);
    expect(sessionIds(await searchJson({ literal, machine: 'desk' }))).toEqual(['loc-a']);
  });

  it('rejects an unknown name with the known machines, even with --json', async () => {
    for (const json of [false, true]) {
      await expect(query.querySearch(client, { query: 'start', machine: 'tower', json })).rejects.toThrow(
        `known machines: "desk" (${localMachine().id}), "Laptop" (${REMOTE})`,
      );
    }
  });

  it.each(['memory', 'all'] as const)('scope %s finds memory unfiltered and for this machine only', async (scope) => {
    for (const machine of [undefined, 'desk']) {
      const text = await query.querySearch(client, { query: 'start', scope, machine });
      expect(text, String(machine)).toContain(MEMORY_TITLE);
      expect(text, String(machine)).not.toMatch(MEMORY_SKIPPED);
    }
    const other = await query.querySearch(client, { query: 'start', scope, machine: 'laptop' });
    expect(other).not.toContain(MEMORY_TITLE);
    expect(other).toMatch(MEMORY_SKIPPED);
    expect(other.includes('session rem-a')).toBe(scope === 'all');
  });

  it('says that memory was skipped only when the scope asks for it, also without hits', async () => {
    const none = { query: 'nosuchwordanywhere', machine: 'laptop' };
    expect(await query.querySearch(client, { ...none, scope: 'all' })).toMatch(MEMORY_SKIPPED);
    expect(await query.querySearch(client, { ...none, scope: 'sessions' })).not.toMatch(MEMORY_SKIPPED);
    expect(await query.querySearch(client, none)).not.toMatch(MEMORY_SKIPPED);
  });

  it('--json is the raw API response when memory was skipped', async () => {
    const raw = await client.search({ q: 'start', machine: REMOTE, type: 'all', scope: 'all', format: 'plain' });
    expect(raw.memory).toEqual([]);
    expect(await searchJson({ scope: 'all', machine: 'laptop' })).toEqual(raw);
  });

  it('an unfiltered search works when the machine list fails', async () => {
    const text = await query.querySearch(new NoMachines(baseUrl), { query: 'start', scope: 'all' });
    expect(text).toContain('session rem-a');
    expect(text).toContain(MEMORY_TITLE);
  });
});

describe('the search command line', () => {
  const argv = process.argv;
  const exitCode = process.exitCode;

  afterEach(() => {
    vi.restoreAllMocks();
    process.argv = argv;
    process.exitCode = exitCode;
  });

  async function run(...args: string[]): Promise<{ out: string; err: string; code: typeof process.exitCode }> {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.argv = ['node', 'claudescope', ...args];
    process.exitCode = undefined;
    await cli.main();
    return { out: out.mock.calls.join('\n'), err: err.mock.calls.join('\n'), code: process.exitCode };
  }

  it('passes --machine on to the search', async () => {
    const { out, code } = await run('search', 'start', '--machine', 'laptop');
    expect(code).toBeUndefined();
    expect(out).toContain('session rem-a');
    expect(out).not.toContain('session loc-a');
  });

  it('rejects a blank --machine', async () => {
    const { out, err, code } = await run('search', 'start', '--machine', ' ');
    expect(code).toBe(1);
    expect(err).toContain('--machine');
    expect(out).toBe('');
  });
});

describe('MCP search_transcripts machine', () => {
  const FRAME_END = '----- end recorded transcript -----';

  it.each(MODES)('narrows by machine; a blank one is no filter (%s)', async (_label, literal) => {
    const { text } = await callTool('search_transcripts', { query: 'start', literal, machine: 'LAPTOP' });
    expect(text).toContain('session rem-a');
    expect(text).not.toContain('session loc-a');
    const blank = await callTool('search_transcripts', { query: 'start', literal, machine: ' ' });
    expect(blank.text).toContain('session rem-a');
    expect(blank.text).toContain('session loc-a');
  });

  it('an unknown machine is a tool error, with the synced names framed as recorded data', async () => {
    const res = await callTool('search_transcripts', { query: 'start', machine: 'tower' });
    expect(res.isError).toBe(true);
    const [before, framed] = res.text.split('----- begin recorded transcript -----');
    expect(before).toContain('Unknown machine "tower"');
    expect(before).not.toContain('Laptop');
    expect(framed).toContain(`"Laptop" (${REMOTE})`);
  });

  it('says outside the frame, without a machine name, that memory was skipped', async () => {
    const hits = await callTool('search_transcripts', { query: 'start', scope: 'all', machine: 'laptop' });
    expect(hits.text).not.toContain(MEMORY_TITLE);
    const [framed, after] = hits.text.split(FRAME_END);
    expect(framed).toContain('session rem-a');
    expect(framed).not.toMatch(MEMORY_SKIPPED);
    expect(after).toMatch(MEMORY_SKIPPED);
    expect(after).not.toMatch(/laptop|desk/i);

    const none = await callTool('search_transcripts', { query: 'start', scope: 'memory', machine: 'laptop' });
    expect(none.isError).toBe(false);
    expect(none.text).toMatch(MEMORY_SKIPPED);
    expect(none.text).not.toMatch(/laptop|desk/i);
  });

  it('finds memory for this machine, and does not mention it for scope sessions', async () => {
    const local = await callTool('search_transcripts', { query: 'start', scope: 'all', machine: 'desk' });
    expect(local.text).toContain(MEMORY_TITLE);
    expect(local.text).not.toMatch(MEMORY_SKIPPED);
    const sessions = await callTool('search_transcripts', { query: 'start', scope: 'sessions', machine: 'laptop' });
    expect(sessions.text).not.toMatch(MEMORY_SKIPPED);
  });

  it('an unfiltered or blank search works when the machine list fails', async () => {
    const broken = await connectMcp(new NoMachines(baseUrl));
    try {
      for (const args of [{}, { machine: ' ' }]) {
        const res = await callTool('search_transcripts', { query: 'start', ...args }, broken);
        expect(res.isError).toBe(false);
        expect(res.text).toContain('session rem-a');
      }
      expect((await callTool('search_transcripts', { query: 'start', machine: 'laptop' }, broken)).isError).toBe(true);
    } finally {
      await broken.close();
    }
  });
});
