/**
 * `--machine` on the CLI query functions and `machine` on the MCP tools, over
 * a real daemon API with a local machine and one mirror. The resolution rules
 * are pinned in machine-resolve.test.ts; this file checks the wiring: a name
 * reaches the API as an id on every call path (sessions, analytics, tool
 * usage, digest, and the MCP tools, which call the client directly), and MCP
 * session rows name their machine once there are two.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AnalyticsResponse, DigestResponse, SessionMeta, ToolUsageResponse } from '@claudescope/shared';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { jsonl } from './helpers.js';
import { mirrorRoot, sandboxEnv, writeMirrorMachine } from './mirror-fixture.js';

const box = sandboxEnv('claudescope-machine-cli-');
// The env var outranks settings.json and would shadow the local name below.
delete process.env.CLAUDESCOPE_MACHINE_NAME;

const { reindex } = await import('../src/data/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { saveSettings } = await import('../src/settings.js');
const { localMachine } = await import('../src/machine.js');
const { ApiClient } = await import('../src/agent/api-client.js');
const { createMcpServer } = await import('../src/agent/mcp.js');
const query = await import('../src/agent/query.js');

const REMOTE = randomUUID();
const CWD = '/tmp/machcli';

/** A one-response Claude Code session on `model` that calls `tool`. */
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

let app: FastifyInstance;
let client: InstanceType<typeof ApiClient>;
let mcp: Client;
let baseUrl: string;

/** An MCP client over its own server, reaching the daemon through `api`. */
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
  writeMirrorMachine(box.mirrorDir, REMOTE, { id: REMOTE, name: 'Laptop' });
  writeSession(mirrorRoot(box.mirrorDir, REMOTE, 'claude-code'), 'rem-a', 'claude-sonnet-4-5', 'Grep');

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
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
    class NoMachines extends ApiClient {
      override async machines(): Promise<never> {
        throw new Error('machines down');
      }
    }
    const broken = await connectMcp(new NoMachines(baseUrl));
    try {
      const plain = await callTool('list_sessions', {}, broken);
      expect(plain.isError).toBe(false);
      expect(plain.text).toContain('rem-a');
      expect(plain.text).not.toContain(' · on ');
      expect((await callTool('list_sessions', { machine: 'desk' }, broken)).isError).toBe(true);
      // A daemon failure is an operational error, not recorded data.
      const analytics = await callTool('get_analytics', { machine: 'desk' }, broken);
      expect(analytics.isError).toBe(true);
      expect(analytics.text).not.toContain('begin recorded transcript');
    } finally {
      await broken.close();
    }
  });
});
