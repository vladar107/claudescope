/**
 * FreeHand extensions and memory, read live from a sandboxed `~/.freehand`
 * (the parent of FREEHAND_SESSIONS_DIR):
 *   - `config.json` `mcp_servers`: a command server and a url server;
 *   - `config.json` `hooks`: an event's value may be a bare command string, a
 *     `{ command, timeout_s }` object, or a list of either; blank commands are
 *     skipped;
 *   - no plugins concept → `plugins: null`;
 *   - `AGENTS.md` is global memory when present, and nothing when absent.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ExtensionsResponse, MemoryResponse } from '@claudescope/shared';

const work = realpathSync(mkdtempSync(join(tmpdir(), 'claudescope-freehand-ext-')));
const home = join(work, 'freehand');

process.env.CLAUDE_PROJECTS_DIR = join(work, 'claude-empty', 'projects');
process.env.CODEX_SESSIONS_DIR = join(work, 'codex-empty', 'sessions');
process.env.JUNIE_SESSIONS_DIR = join(work, 'junie-empty', 'sessions');
process.env.PI_SESSIONS_DIR = join(work, 'pi-empty', 'sessions');
process.env.OPENCODE_DATA_DIR = join(work, 'opencode-empty');
process.env.OPENCODE_CONFIG_DIR = join(work, 'opencode-config-empty');
process.env.COPILOT_SESSIONS_DIR = join(work, 'copilot-empty', 'sessions');
process.env.ANTIGRAVITY_CLI_DIR = join(work, 'antigravity-empty');
process.env.ANTIGRAVITY_DIR = join(work, 'antigravity-desktop-empty');
process.env.GROK_SESSIONS_DIR = join(work, 'grok-empty', 'sessions');
process.env.FREEHAND_SESSIONS_DIR = join(home, 'sessions');
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.REINDEX_INTERVAL_MS = '0';

function writeFixtures(): void {
  mkdirSync(join(home, 'sessions'), { recursive: true });
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      mcp_servers: {
        files: { command: 'npx', args: ['-y', 'mcp-files'], env: { FILES_TOKEN: '${FILES_TOKEN}' } },
        remote: { url: 'https://mcp.test/v1', headers: { Authorization: 'Bearer ${REMOTE_TOKEN}' } },
      },
      hooks: {
        on_session_start: './start.sh',
        pre_bash: { command: './guard.sh', timeout_s: 5 },
        post_turn: ['./notify.sh', { command: './log.sh', timeout_s: 2.5 }, '   '],
        post_bash: ['', null, 5, ['./nested.sh'], { timeout_s: 3 }],
        pre_bsah: './typo.sh',
      },
    }),
  );
  writeFileSync(join(home, 'AGENTS.md'), '# House rules\n\nAlways run the tests.\n');
}

let app: FastifyInstance;
let closeConnection: (() => Promise<void>) | undefined;

beforeAll(async () => {
  writeFixtures();
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/index.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));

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

async function freehandExtensions() {
  const res = (await app.inject({ method: 'GET', url: '/api/extensions' })).json() as ExtensionsResponse;
  const fh = res.agents.find((a) => a.connectorId === 'freehand');
  if (!fh) throw new Error('freehand missing from /api/extensions');
  return fh;
}

async function freehandMemory() {
  const res = (await app.inject({ method: 'GET', url: '/api/memory' })).json() as MemoryResponse;
  return res.global.find((g) => g.connectorId === 'freehand');
}

describe('freehand extensions', () => {
  it('lists command and url MCP servers with key names only', async () => {
    const servers = (await freehandExtensions()).mcpServers!;
    expect(servers.map((s) => s.name).sort()).toEqual(['files', 'remote']);
    expect(servers.find((s) => s.name === 'files')).toMatchObject({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'mcp-files'],
      envKeys: ['FILES_TOKEN'],
      scope: 'user',
    });
    expect(servers.find((s) => s.name === 'remote')).toMatchObject({
      transport: 'http',
      url: 'https://mcp.test/v1',
      headerKeys: ['Authorization'],
      scope: 'user',
    });
  });

  it('reads a string, an object, and a list of hooks, skipping blank commands', async () => {
    const hooks = (await freehandExtensions()).hooks!;
    const shape = hooks
      .map(({ event, type, command, timeoutSec }) => ({ event, type, command, timeoutSec }))
      .sort((x, y) => `${x.event} ${x.command}`.localeCompare(`${y.event} ${y.command}`));
    expect(shape).toEqual([
      { event: 'on_session_start', type: 'command', command: './start.sh', timeoutSec: undefined },
      { event: 'post_turn', type: 'command', command: './log.sh', timeoutSec: 2.5 },
      { event: 'post_turn', type: 'command', command: './notify.sh', timeoutSec: undefined },
      { event: 'pre_bash', type: 'command', command: './guard.sh', timeoutSec: 5 },
    ]);
    expect(hooks.every((h) => h.scope === 'user' && h.sourcePath.endsWith('config.json'))).toBe(true);
  });

  it('reports plugins as unsupported', async () => {
    expect((await freehandExtensions()).plugins).toBeNull();
  });
});

describe('freehand memory', () => {
  it('lists ~/.freehand/AGENTS.md as global memory, and nothing once it is gone', async () => {
    const fh = await freehandMemory();
    expect(fh?.label).toBe('FreeHand');
    expect(fh?.sources).toHaveLength(1);
    expect(fh?.sources[0]).toMatchObject({ title: 'AGENTS.md (global)', kind: 'document' });
    expect(fh?.sources[0]?.markdown).toContain('Always run the tests.');

    rmSync(join(home, 'AGENTS.md'));
    expect(await freehandMemory()).toBeUndefined();
  });
});
