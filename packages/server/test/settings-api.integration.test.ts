import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-settings-api-'));
const home = join(work, 'home');
const settingsPath = join(home, 'settings.json');
const claudeDir = join(work, 'claude');
const grokDirA = join(work, 'grok-a');
const grokDirB = join(work, 'grok-b');

process.env.CLAUDE_PROJECTS_DIR = claudeDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = home;
delete process.env.GROK_SESSIONS_DIR;

const BASE_MS = Date.parse('2026-06-20T10:00:00.000Z');
const iso = (s: number) => new Date(BASE_MS + s * 1000).toISOString();

function writeGrokSession(sessionsDir: string, id: string, prompt: string): void {
  const dir = join(sessionsDir, '%2Ftmp%2Fsettingsproj', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'summary.json'),
    JSON.stringify({
      info: { id, cwd: '/tmp/settingsproj' },
      created_at: iso(0),
      updated_at: iso(60),
      current_model_id: 'grok-4.5',
      generated_title: `Session ${id}`,
    }),
  );
  writeFileSync(
    join(dir, 'chat_history.jsonl'),
    jsonl([
      { type: 'user', prompt_index: 0, content: [{ type: 'text', text: `<user_query>\n${prompt}\n</user_query>` }] },
      { type: 'assistant', content: 'done', model_id: 'grok-4.5' },
    ]),
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  mkdirSync(claudeDir, { recursive: true });
  writeGrokSession(grokDirA, 'grok-sess-a', 'session living in dir A');
  writeGrokSession(grokDirB, 'grok-sess-b', 'session living in dir B');
  mkdirSync(home, { recursive: true });
  writeFileSync(settingsPath, `${JSON.stringify({ schemaVersion: 1, grokSessionsDir: grokDirA }, null, 2)}\n`);

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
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

const get = (url: string) => app.inject({ method: 'GET', url });
const put = (set: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url: '/api/settings', payload: { set } });
const sessionIds = async (): Promise<string[]> =>
  ((await get('/api/sessions')).json() as { id: string }[]).map((s) => s.id).sort();

type SettingsBody = {
  schemaVersion: number;
  editable: Record<string, unknown>[];
  readOnly: Record<string, unknown>[];
};
const row = (body: SettingsBody, key: string) => body.editable.find((r) => r.key === key)!;

describe('GET /api/settings', () => {
  it('reports the file-sourced grok row and the env-sourced claude row with provenance', async () => {
    const res = await get('/api/settings');
    expect(res.statusCode).toBe(200);
    const body = res.json() as SettingsBody;
    expect(body.schemaVersion).toBe(1);

    expect(row(body, 'grokSessionsDir')).toMatchObject({
      source: 'file',
      effective: grokDirA,
      fileValue: grokDirA,
      exists: true,
      connectorId: 'grok',
      type: 'path',
      envVar: 'GROK_SESSIONS_DIR',
      live: true,
    });

    const claude = row(body, 'claudeProjectsDir');
    expect(claude).toMatchObject({ source: 'env', effective: claudeDir, exists: true });
    expect(claude.fileValue).toBeUndefined();

    const homeRow = body.readOnly.find((r) => r.key === 'claudescopeHome');
    expect(homeRow).toMatchObject({ source: 'env' });
    expect(body.readOnly.some((r) => r.key === 'port')).toBe(true);
  });

  it('indexes sessions from the file-configured grok dir', async () => {
    expect(await sessionIds()).toEqual(['grok-sess-a']);
    const sessions = (await get('/api/sessions')).json() as { id: string; connectorId: string }[];
    expect(sessions[0]!.connectorId).toBe('grok');
  });
});

describe('PUT /api/settings', () => {
  it('re-points the grok source dir live: dir B appears, dir A is pruned', async () => {
    const res = await put({ grokSessionsDir: grokDirB });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      settings: SettingsBody;
      applied: { key: string; live: boolean }[];
      warnings: unknown[];
    };
    expect(body.applied).toContainEqual({ key: 'grokSessionsDir', live: true });
    expect(body.warnings).toEqual([]);
    expect(row(body.settings, 'grokSessionsDir')).toMatchObject({
      source: 'file',
      effective: grokDirB,
      exists: true,
    });

    const re = await app.inject({ method: 'POST', url: '/api/reindex' });
    expect(re.statusCode).toBe(200);

    expect(await sessionIds()).toEqual(['grok-sess-b']);
  });

  it('saves an env-shadowed key with a warning; the effective value stays env', async () => {
    const claudeAlt = join(work, 'claude-alt');
    mkdirSync(claudeAlt, { recursive: true });

    const res = await put({ claudeProjectsDir: claudeAlt });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { settings: SettingsBody; warnings: { key: string; message: string }[] };
    expect(body.warnings).toContainEqual({
      key: 'claudeProjectsDir',
      message: expect.stringContaining('$CLAUDE_PROJECTS_DIR'),
    });

    expect(row(body.settings, 'claudeProjectsDir')).toMatchObject({
      source: 'env',
      effective: claudeDir,
      fileValue: claudeAlt,
    });
    const onDisk = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk.claudeProjectsDir).toBe(claudeAlt);
  });

  it('rejects an invalid interval with per-field errors and leaves the file untouched', async () => {
    const before = readFileSync(settingsPath, 'utf8');
    const res = await put({ reindexIntervalMs: 500 });
    expect(res.statusCode).toBe(400);
    const body = res.json() as { error: string; fields: Record<string, string> };
    expect(body.fields.reindexIntervalMs).toMatch(/1000/);
    expect(readFileSync(settingsPath, 'utf8')).toBe(before);
  });

  it('rejects an unknown key', async () => {
    const res = await put({ nonsenseKey: '/x' });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { fields: Record<string, string> }).fields.nonsenseKey).toBe(
      'unknown setting',
    );
  });

  it('rejects a malformed body (missing or empty set)', async () => {
    const noSet = await app.inject({ method: 'PUT', url: '/api/settings', payload: {} });
    expect(noSet.statusCode).toBe(400);
    const emptySet = await put({});
    expect(emptySet.statusCode).toBe(400);
  });
});
