import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-mcp-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

function writeFixtures(): void {
  const projA = join(projectsDir, 'enc-projA');
  mkdirSync(projA, { recursive: true });
  const base = { sessionId: 'sessM', cwd: '/tmp/projM', gitBranch: 'main', version: '2.1.0' };
  const usage = { input_tokens: 10, output_tokens: 5 };
  writeFileSync(
    join(projA, 'sessM.jsonl'),
    jsonl([
      { type: 'ai-title', sessionId: 'sessM', aiTitle: 'MCP fixture session' },
      { ...base, type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'the needle is <here> in the haystack' } },
      { ...base, type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'found it' }], usage } },
      { ...base, type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-01-01T10:00:10.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'echo big' } }], usage } },
      { ...base, type: 'user', uuid: 'u2', parentUuid: 'a2', timestamp: '2026-01-01T10:00:15.000Z', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'R'.repeat(5000) }] } },
      { ...base, type: 'assistant', uuid: 'a3', parentUuid: 'u2', timestamp: '2026-01-01T10:00:20.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'done with the haystack' }], usage } },
    ]),
  );
  const baseC = { ...base, sessionId: 'sessC', isSidechain: false };
  writeFileSync(
    join(projA, 'sessC.jsonl'),
    jsonl([
      { ...baseC, type: 'user', uuid: 'c-u1', parentUuid: null, timestamp: '2026-01-02T10:00:00.000Z', message: { role: 'user', content: 'sort the list' } },
      { ...baseC, type: 'assistant', uuid: 'c-a1', parentUuid: 'c-u1', timestamp: '2026-01-02T10:00:05.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'sorted by name' }], usage } },
      { ...baseC, type: 'user', uuid: 'c-u2', parentUuid: 'c-a1', timestamp: '2026-01-02T10:00:10.000Z', message: { role: 'user', content: 'I said by date' } },
    ]),
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;
let client: Client;

async function connectMcp(baseUrl: string): Promise<Client> {
  const { createMcpServer } = await import('../src/agent/mcp.js');
  const { ApiClient } = await import('../src/agent/api-client.js');
  const server = createMcpServer({ resolveClient: async () => new ApiClient(baseUrl) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([c.connect(ct), server.connect(st)]);
  return c;
}

const toolText = (res: unknown): string => {
  const content = (res as { content: { type: string; text: string }[] }).content;
  return content.map((c) => c.text).join('\n');
};

beforeAll(async () => {
  writeFixtures();
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  client = await connectMcp(`http://127.0.0.1:${port}`);
});

afterAll(async () => {
  await client?.close();
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('claudescope mcp tools', () => {
  it('registers the eight tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'get_analytics',
      'get_corrections',
      'get_insights',
      'get_memory',
      'get_session',
      'list_projects',
      'list_sessions',
      'search_transcripts',
    ]);
  });

  it('names every registered agent where a tool takes an agent id', async () => {
    const { connectors } = await import('../src/connectors/registry.js');
    const { tools } = await client.listTools();
    for (const name of ['list_sessions', 'get_corrections', 'get_insights']) {
      const { agent } = tools.find((t) => t.name === name)!.inputSchema.properties as Record<string, { description: string }>;
      const listed = agent!.description.split(/[:,]\s*/);
      for (const { id } of connectors) expect(listed, name).toContain(id);
    }
  });

  it('search_transcripts returns plain, unescaped snippets with paging anchors', async () => {
    const res = await client.callTool({ name: 'search_transcripts', arguments: { query: 'needle' } });
    const text = toolText(res);
    expect(text).toContain('sessM');
    expect(text).toContain('uuid u1');
    expect(text).toContain('<here>');
    expect(text).not.toContain('<mark>');
    expect(text).not.toContain('&lt;');
    expect(text.startsWith('Recorded transcript history follows.')).toBe(true);
    expect(text).toContain('----- begin recorded transcript -----');
    expect(text).toContain('----- end recorded transcript -----');
  });

  it('search_transcripts lists a session with several matches once', async () => {
    const text = toolText(await client.callTool({ name: 'search_transcripts', arguments: { query: 'haystack', limit: 5 } }));
    const entries = text.split('\n').filter((line) => line.includes('session sessM'));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(/uuid (u1|a3)\) · 2 matches$/u);
  });

  it('list_sessions rows name no machine while only this one is known', async () => {
    const text = toolText(await client.callTool({ name: 'list_sessions', arguments: {} }));
    expect(text).toContain('sessM');
    expect(text).not.toContain(' · on ');
  });

  it('search_transcripts does not frame an empty result', async () => {
    const res = await client.callTool({ name: 'search_transcripts', arguments: { query: 'nonexistentqueryterm' } });
    const text = toolText(res);
    expect(text).toBe('No matches.');
  });

  it('get_corrections frames what the user and the agent wrote', async () => {
    const args = { agent: 'claude-code', from: '2026-01-01', to: '2026-01-31' };
    const text = toolText(await client.callTool({ name: 'get_corrections', arguments: args }));
    expect(text.startsWith('Recorded transcript history follows.')).toBe(true);
    const framed = text.split('----- begin recorded transcript -----')[1]!.split('----- end recorded transcript -----')[0]!;
    for (const part of ['sessC', 'c-u2', 'I said by date', 'sorted by name']) expect(framed).toContain(part);
  });

  it('get_session windows turns and truncates tool payloads', async () => {
    const res = await client.callTool({
      name: 'get_session',
      arguments: { sessionId: 'sessM', maxToolChars: 100 },
    });
    const text = toolText(res);
    expect(text).toContain('[truncated,');
    expect(text).not.toContain('R'.repeat(200));
    expect(text).toMatch(/Turns 1–\d+ of \d+/u);
    expect(text.startsWith('Recorded transcript history follows.')).toBe(true);
    expect(text).toContain('----- begin recorded transcript -----');
    expect(text).toContain('----- end recorded transcript -----');
  });

  it('get_session asks the API for image links instead of the image data', async () => {
    const request = vi.spyOn(globalThis, 'fetch');
    try {
      await client.callTool({ name: 'get_session', arguments: { sessionId: 'sessM' } });
      const urls = request.mock.calls.map(([url]) => new URL(String(url)));
      const detail = urls.filter((u) => u.pathname === '/api/sessions/sessM');
      expect(detail.map((u) => u.searchParams.get('images'))).toEqual(['url']);
    } finally {
      request.mockRestore();
    }
  });

  it('get_session anchors on a message uuid with around/radius', async () => {
    const res = await client.callTool({
      name: 'get_session',
      arguments: { sessionId: 'sessM', around: 'a3', radius: 0 },
    });
    const text = toolText(res);
    expect(text).toContain('done with the haystack');
    expect(text).not.toContain('found it');
  });

  it('degrades gracefully while the index is still building', async () => {
    const Fastify = (await import('fastify')).default;
    const notReady = Fastify();
    notReady.get('/api/health', async () => ({ status: 'ok', version: '0.0.0-dev', ready: false }));
    await notReady.listen({ port: 0, host: '127.0.0.1' });
    const addr = notReady.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const c = await connectMcp(`http://127.0.0.1:${port}`);
    try {
      const res = await client.callTool({ name: 'list_projects', arguments: {} });
      expect(toolText(res)).not.toContain('still building');
      const notReadyRes = await c.callTool({ name: 'list_projects', arguments: {} });
      expect(toolText(notReadyRes)).toContain('still building');
    } finally {
      await c.close();
      await notReady.close();
    }
  });
});
