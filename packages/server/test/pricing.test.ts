import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { PricingConfig } from '@claudescope/shared';
import { bumpMtime, jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-pricing-merge-'));
const pricingPath = join(work, 'pricing.json');
const fetchedPath = join(work, 'pricing.fetched.json');
const projectsDir = join(work, 'projects');
const dbPath = join(work, 'index.duckdb');

process.env.PRICING_PATH = pricingPath;
process.env.FETCHED_PRICING_PATH = fetchedPath;
process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = dbPath;
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.PRICING_REFRESH_INTERVAL_MS = '0';

const BASE: PricingConfig = {
  models: {
    'claude-opus-4-8': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
    'only-in-base': { input: 9, output: 9, cacheWrite: 9, cacheRead: 9 },
    'claude-opus-4-1[1m]': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5, contextWindow: 1000000 },
    'claude-cache1h-explicit': { input: 20, output: 100, cacheWrite: 25, cacheRead: 2, cacheWrite1h: 45 },
    'claude-opus-5-5': {
      input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5,
      fast: { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.4, cacheWrite1h: 16 },
    },
    'claude-fast-no1h': {
      input: 4, output: 20, cacheWrite: 5, cacheRead: 0.4,
      fast: { input: 6, output: 30, cacheWrite: 7.5, cacheRead: 0.6 },
    },
    'gpt-5-fast-test': {
      input: 2, output: 10, cacheWrite: 0, cacheRead: 0.2,
      fast: { input: 5, output: 25, cacheWrite: 0, cacheRead: 1 },
    },
  },
  families: {
    sonnet: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
    opus: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5, contextWindow: 200000 },
  },
  default: { input: 1, output: 2, cacheWrite: 0, cacheRead: 0 },
};

const writeJson = (path: string, value: unknown): void =>
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

const { loadPricing, contextWindowFor } = await import('../src/data/pricing/rates.js');
const { reconcilePricingConfig, PRICING_SCHEMA_VERSION } = await import('../src/config.js');

describe('loadPricing — layered merge', () => {
  beforeAll(() => {
    writeJson(pricingPath, BASE);
    if (existsSync(fetchedPath)) rmSync(fetchedPath);
  });

  it('returns the base config when no fetched snapshot exists', () => {
    const cfg = loadPricing();
    expect(cfg.models['claude-opus-4-8']).toEqual(BASE.models['claude-opus-4-8']);
    expect(cfg.families).toEqual(BASE.families);
    expect(cfg.default).toEqual(BASE.default);
  });

  it('lets fetched rates win per exact id, keeps base-only models, base families/default', () => {
    writeJson(fetchedPath, {
      fetchedAt: new Date().toISOString(),
      models: {
        'claude-opus-4-8': { input: 20, output: 100, cacheWrite: 25, cacheRead: 2 },
        'gpt-5-codex': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0 },
      },
    });

    const cfg = loadPricing();
    expect(cfg.models['claude-opus-4-8']).toEqual({ input: 20, output: 100, cacheWrite: 25, cacheRead: 2 });
    expect(cfg.models['only-in-base']).toEqual(BASE.models['only-in-base']);
    expect(cfg.models['gpt-5-codex']).toEqual({ input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0 });
    expect(cfg.families).toEqual(BASE.families);
    expect(cfg.default).toEqual(BASE.default);
  });

  it('ignores a corrupt fetched file (base-only, no throw)', () => {
    writeFileSync(fetchedPath, '{ this is not json');
    bumpMtime(fetchedPath);
    const cfg = loadPricing();
    expect(cfg.models['claude-opus-4-8']).toEqual(BASE.models['claude-opus-4-8']);
    expect(cfg.models['gpt-5-codex']).toBeUndefined();
  });

  it('carries a fetched context window through sanitize and drops an unusable one silently', () => {
    writeJson(fetchedPath, {
      fetchedAt: new Date().toISOString(),
      models: {
        'gpt-5-codex': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0, contextWindow: 400000 },
        'gpt-5': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0, contextWindow: -1 },
        'claude-opus-4-1[1m]': { input: 20, output: 100, cacheWrite: 25, cacheRead: 2, contextWindow: 200000 },
      },
    });
    bumpMtime(fetchedPath);
    const cfg = loadPricing();
    expect(cfg.models['gpt-5-codex']?.contextWindow).toBe(400000);
    expect(cfg.models['gpt-5']).toEqual({ input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0 });
    expect(cfg.models['claude-opus-4-1[1m]']).toEqual({
      input: 20, output: 100, cacheWrite: 25, cacheRead: 2, contextWindow: 1000000,
    });
  });

  it('resolves a context window by exact id, then family, else unknown', () => {
    const cfg = loadPricing();
    expect(contextWindowFor('gpt-5-codex', cfg)).toBe(400000);
    expect(contextWindowFor('claude-opus-4-1-20250805', cfg)).toBe(200000);
    expect(contextWindowFor('claude-sonnet-4-5', cfg)).toBeUndefined();
    expect(contextWindowFor('some-local-model', cfg)).toBeUndefined();
    expect(contextWindowFor(null, cfg)).toBeUndefined();
  });

  it('re-reads when the fetched file mtime changes (cache invalidation)', () => {
    writeJson(fetchedPath, {
      fetchedAt: new Date().toISOString(),
      models: { 'claude-opus-4-8': { input: 1, output: 1, cacheWrite: 1, cacheRead: 1 } },
    });
    bumpMtime(fetchedPath);
    const cfg = loadPricing();
    expect(cfg.models['claude-opus-4-8']).toEqual({ input: 1, output: 1, cacheWrite: 1, cacheRead: 1 });

    writeJson(fetchedPath, {
      fetchedAt: new Date().toISOString(),
      models: { 'claude-opus-4-8': { input: 7, output: 8, cacheWrite: 9, cacheRead: 10 } },
    });
    bumpMtime(fetchedPath);
    const reloaded = loadPricing();
    expect(reloaded.models['claude-opus-4-8']).toEqual({ input: 7, output: 8, cacheWrite: 9, cacheRead: 10 });
  });

  it('keeps a valid cacheWrite1h rate and drops an unusable one silently', () => {
    writeJson(fetchedPath, {
      fetchedAt: new Date().toISOString(),
      models: {
        'gpt-5-codex': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0, cacheWrite1h: 2.5 },
        'gpt-5': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0, cacheWrite1h: -1 },
      },
    });
    bumpMtime(fetchedPath);
    const cfg = loadPricing();
    expect(cfg.models['gpt-5-codex']?.cacheWrite1h).toBe(2.5);
    expect(cfg.models['gpt-5']).toEqual({ input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0 });
  });

  it('keeps a valid fast rate block and drops an unusable one silently', () => {
    writeJson(fetchedPath, {
      fetchedAt: new Date().toISOString(),
      models: {
        'gpt-5-codex': {
          input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0,
          fast: { input: 2.5, output: 20, cacheWrite: 1, cacheRead: 0.25 },
        },
        'gpt-5': {
          input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0,
          fast: { input: 2.5, output: 20, cacheWrite: 1, cacheRead: -1 },
        },
      },
    });
    bumpMtime(fetchedPath);
    const cfg = loadPricing();
    expect(cfg.models['gpt-5-codex']?.fast).toEqual({ input: 2.5, output: 20, cacheWrite: 1, cacheRead: 0.25 });
    expect(cfg.models['gpt-5']).toEqual({ input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0 });
  });

  it('keeps the shipped/user fast block when the fetched overlay for that id carries none', () => {
    writeJson(fetchedPath, {
      fetchedAt: new Date().toISOString(),
      models: { 'claude-opus-5-5': { input: 6, output: 30, cacheWrite: 7.5, cacheRead: 0.6 } },
    });
    bumpMtime(fetchedPath);
    const cfg = loadPricing();
    expect(cfg.models['claude-opus-5-5']).toEqual({
      input: 6, output: 30, cacheWrite: 7.5, cacheRead: 0.6,
      fast: BASE.models['claude-opus-5-5']!.fast,
    });
  });
});

describe('reconcilePricingConfig — versioned migration', () => {
  let dir: string;
  let userPath: string;
  let defaultPath: string;

  const SHIPPED = {
    schemaVersion: PRICING_SCHEMA_VERSION,
    models: {
      'shared-model': { input: 2, output: 2, cacheWrite: 2, cacheRead: 2 },
      'shipped-only': { input: 9, output: 9, cacheWrite: 9, cacheRead: 9 },
    },
    families: {
      opus: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
      newfam: { input: 7, output: 7, cacheWrite: 7, cacheRead: 7 },
    },
    providers: {
      lmstudio: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
      ollama: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    },
    default: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'claudescope-pricing-migrate-'));
    userPath = join(dir, 'pricing.json');
    defaultPath = join(dir, 'pricing.default.json');
    writeJson(defaultPath, SHIPPED);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('seeds the user copy on first run', () => {
    reconcilePricingConfig(userPath, defaultPath);
    expect(existsSync(userPath)).toBe(true);
    expect(JSON.parse(readFileSync(userPath, 'utf8')).schemaVersion).toBe(PRICING_SCHEMA_VERSION);
  });

  it('migrates a legacy copy: preserves user edits, adds new shipped keys, backs up', () => {
    const legacyUser = {
      models: {
        'shared-model': { input: 99, output: 99, cacheWrite: 99, cacheRead: 99 },
        'user-only': { input: 1, output: 1, cacheWrite: 1, cacheRead: 1 },
      },
      families: { opus: { input: 100, output: 100, cacheWrite: 100, cacheRead: 100 } },
      default: { input: 42, output: 42, cacheWrite: 42, cacheRead: 42 },
    };
    writeJson(userPath, legacyUser);

    reconcilePricingConfig(userPath, defaultPath);

    expect(JSON.parse(readFileSync(`${userPath}.bak`, 'utf8'))).toEqual(legacyUser);

    const merged = JSON.parse(readFileSync(userPath, 'utf8'));
    expect(merged.schemaVersion).toBe(PRICING_SCHEMA_VERSION);
    expect(merged.models['shared-model']).toEqual(legacyUser.models['shared-model']);
    expect(merged.families.opus).toEqual(legacyUser.families.opus);
    expect(merged.default).toEqual(legacyUser.default);
    expect(merged.models['user-only']).toEqual(legacyUser.models['user-only']);
    expect(merged.models['shipped-only']).toEqual(SHIPPED.models['shipped-only']);
    expect(merged.families.newfam).toEqual(SHIPPED.families.newfam);
  });

  it('adds the shipped providers set when migrating a v2 copy that predates providers', () => {
    const v2User = {
      schemaVersion: 2,
      models: { 'shared-model': { input: 99, output: 99, cacheWrite: 99, cacheRead: 99 } },
      families: { opus: { input: 100, output: 100, cacheWrite: 100, cacheRead: 100 } },
      default: { input: 42, output: 42, cacheWrite: 42, cacheRead: 42 },
    };
    writeJson(userPath, v2User);

    reconcilePricingConfig(userPath, defaultPath);

    const merged = JSON.parse(readFileSync(userPath, 'utf8'));
    expect(merged.schemaVersion).toBe(PRICING_SCHEMA_VERSION);
    expect(merged.models['shared-model']).toEqual(v2User.models['shared-model']);
    expect(merged.providers.lmstudio).toEqual({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
  });

  it('keeps a user-defined provider entry through the merge and still gains shipped ids', () => {
    const withProxy = {
      schemaVersion: 2,
      models: {},
      providers: { 'my-proxy': { input: 4, output: 8, cacheWrite: 0, cacheRead: 1 } },
      default: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
    };
    writeJson(userPath, withProxy);

    reconcilePricingConfig(userPath, defaultPath);

    const merged = JSON.parse(readFileSync(userPath, 'utf8'));
    expect(merged.providers['my-proxy']).toEqual({ input: 4, output: 8, cacheWrite: 0, cacheRead: 1 });
    expect(merged.providers.lmstudio).toEqual({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
  });

  it('is a no-op when the user copy is already current (no rewrite, no backup)', () => {
    writeJson(userPath, SHIPPED);
    const before = statSync(userPath).mtimeMs;
    reconcilePricingConfig(userPath, defaultPath);
    expect(statSync(userPath).mtimeMs).toBe(before);
    expect(existsSync(`${userPath}.bak`)).toBe(false);
  });

  it('leaves a corrupt user file untouched (no throw, no data loss)', () => {
    writeFileSync(userPath, '{ not valid json');
    expect(() => reconcilePricingConfig(userPath, defaultPath)).not.toThrow();
    expect(readFileSync(userPath, 'utf8')).toBe('{ not valid json');
    expect(existsSync(`${userPath}.bak`)).toBe(false);
  });
});

describe('cost via the pricing join table', () => {
  let app: FastifyInstance;
  let closeConnection: () => Promise<void>;
  let queryRows: (conn: unknown, sql: string) => Promise<Record<string, unknown>[]>;
  let getConnection: () => Promise<unknown>;

  beforeAll(async () => {
    writeJson(pricingPath, {
      ...BASE,
      providers: { lmstudio: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 } },
    });
    bumpMtime(pricingPath);
    writeJson(fetchedPath, {
      fetchedAt: new Date().toISOString(),
      models: { 'claude-opus-4-8': { input: 30, output: 150, cacheWrite: 0, cacheRead: 0 } },
    });
    bumpMtime(fetchedPath);

    const piDir = process.env.PI_SESSIONS_DIR as string;
    const piSess = join(piDir, '--tmp-piproj--');
    mkdirSync(piSess, { recursive: true });
    writeFileSync(
      join(piSess, '2026-01-01T10-00-00-000Z_pricing-pi.jsonl'),
      jsonl([
        { type: 'session', version: 3, id: 'pricing-pi-1', timestamp: '2026-01-01T10:00:00.000Z', cwd: '/tmp/piproj' },
        { type: 'message', id: 'pu1', parentId: null, timestamp: '2026-01-01T10:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'local vs gateway' }] } },
        { type: 'message', id: 'pa1', parentId: 'pu1', timestamp: '2026-01-01T10:00:02.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', provider: 'lmstudio', content: [{ type: 'text', text: 'served locally' }], usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 } } },
        { type: 'message', id: 'pa2', parentId: 'pa1', timestamp: '2026-01-01T10:00:03.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', provider: 'custom-gateway', content: [{ type: 'text', text: 'served via gateway' }], usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 } } },
      ]),
    );

    const proj = join(projectsDir, 'enc-projX');
    mkdirSync(proj, { recursive: true });
    const base = { sessionId: 'sessX', cwd: '/tmp/projX', isSidechain: false };
    writeFileSync(
      join(proj, 'sessX.jsonl'),
      jsonl([
        { ...base, type: 'assistant', uuid: 'x1', parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 100, output_tokens: 0 } } },
        { ...base, type: 'assistant', uuid: 'x2', parentUuid: 'x1', timestamp: '2026-01-01T10:00:05.000Z', message: { role: 'assistant', model: 'claude-sonnet-4-5-20251001', content: [{ type: 'text', text: 'b' }], usage: { input_tokens: 100, output_tokens: 0 } } },
        { ...base, type: 'assistant', uuid: 'x3', parentUuid: 'x2', timestamp: '2026-01-01T10:00:10.000Z', message: { role: 'assistant', model: 'some-unknown-model', content: [{ type: 'text', text: 'c' }], usage: { input_tokens: 100, output_tokens: 0 } } },
        { ...base, type: 'assistant', uuid: 'x4', parentUuid: 'x3', timestamp: '2026-01-01T10:00:15.000Z', message: { role: 'assistant', model: 'claude-cache1h-explicit', content: [{ type: 'text', text: 'd' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 400, ephemeral_5m_input_tokens: 600 } } } },
        { ...base, type: 'assistant', uuid: 'x5', parentUuid: 'x4', timestamp: '2026-01-01T10:00:20.000Z', message: { role: 'assistant', model: 'claude-sonnet-4-9-fallback', content: [{ type: 'text', text: 'e' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 300, ephemeral_5m_input_tokens: 700 } } } },
        { ...base, type: 'assistant', uuid: 'x6', parentUuid: 'x5', timestamp: '2026-01-01T10:00:25.000Z', message: { role: 'assistant', model: 'claude-cache1h-explicit', content: [{ type: 'text', text: 'f' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 500 } } },
        { ...base, type: 'assistant', uuid: 'x7', parentUuid: 'x6', timestamp: '2026-01-01T10:00:30.000Z', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'g' }], usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 400, ephemeral_5m_input_tokens: 600 }, speed: 'fast' } } },
        { ...base, type: 'assistant', uuid: 'x8', parentUuid: 'x7', timestamp: '2026-01-01T10:00:35.000Z', message: { role: 'assistant', model: 'claude-fast-no1h', content: [{ type: 'text', text: 'h' }], usage: { input_tokens: 50, output_tokens: 20, cache_creation_input_tokens: 500, cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 300 }, speed: 'fast' } } },
        { ...base, type: 'assistant', uuid: 'x9', parentUuid: 'x8', timestamp: '2026-01-01T10:00:40.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'i' }], usage: { input_tokens: 100, output_tokens: 0, speed: 'fast' } } },
      ]),
    );

    const codexDir = process.env.CODEX_SESSIONS_DIR as string;
    const codexProj = join(codexDir, '2026', '01', '01');
    mkdirSync(codexProj, { recursive: true });
    const ts = (s: number) => `2026-01-01T11:00:${String(s).padStart(2, '0')}.000Z`;
    writeFileSync(
      join(codexProj, 'rollout-2026-01-01T11-00-00-019fbbbb-aaaa-7bbb-8ccc-000000000009.jsonl'),
      jsonl([
        { type: 'session_meta', timestamp: ts(0), payload: { id: 'codex-fast-1', cwd: '/tmp/codexfastproj' } },
        { type: 'turn_context', timestamp: ts(1), payload: { model: 'gpt-5-fast-test' } },
        { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn one, default tier' }] } },
        { type: 'response_item', timestamp: ts(3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok default' }] } },
        { type: 'event_msg', timestamp: ts(4), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 300 } }, rate_limits: {} } },
        { type: 'event_msg', timestamp: ts(5), payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'priority' } } },
        { type: 'response_item', timestamp: ts(6), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn two, priority tier' }] } },
        { type: 'response_item', timestamp: ts(7), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok priority' }] } },
        { type: 'event_msg', timestamp: ts(8), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 100 } }, rate_limits: {} } },
        { type: 'event_msg', timestamp: ts(9), payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'default' } } },
        { type: 'response_item', timestamp: ts(10), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn three, back to default' }] } },
        { type: 'response_item', timestamp: ts(11), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok default again' }] } },
        { type: 'event_msg', timestamp: ts(12), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 50 } }, rate_limits: {} } },
      ]),
    );

    const Fastify = (await import('fastify')).default;
    const { reindex } = await import('../src/data/indexing/index.js');
    ({ getConnection, queryRows } = await import('../src/db/duckdb.js'));
    ({ closeConnection } = await import('../src/db/duckdb.js'));

    app = Fastify();
    await reindex();
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await closeConnection?.();
  });

  const costOf = async (uuid: string): Promise<number> => {
    const conn = await getConnection();
    const rows = await queryRows(conn, `SELECT cost_usd FROM events WHERE uuid = '${uuid}'`);
    return Number(rows[0]?.cost_usd);
  };

  it('uses the exact-id (fetched) rate from the join table', async () => {
    expect(await costOf('x1')).toBeCloseTo((100 * 30) / 1e6, 12);
  });

  it('falls back to a family rate when no exact id joins', async () => {
    expect(await costOf('x2')).toBeCloseTo((100 * 3) / 1e6, 12);
  });

  it('falls back to the default rate when neither id nor family matches', async () => {
    expect(await costOf('x3')).toBeCloseTo((100 * 1) / 1e6, 12);
  });

  it('splits a 1h/5m cache-write row across both rates using an explicit cacheWrite1h', async () => {
    expect(await costOf('x4')).toBeCloseTo((600 * 25 + 400 * 45) / 1e6, 12);
  });

  it('falls back to 2x input for the 1h portion when no cacheWrite1h rate is configured', async () => {
    expect(await costOf('x5')).toBeCloseTo((700 * 3.75 + 300 * 6) / 1e6, 12);
  });

  it('prices a row with no 1h/5m breakdown entirely at the flat cacheWrite rate', async () => {
    expect(await costOf('x6')).toBeCloseTo((500 * 25) / 1e6, 12);
  });

  it('prices a Claude fast row (speed=fast) at the exact-id fast rates, including the 1h/5m split', async () => {
    expect(await costOf('x7')).toBeCloseTo((100 * 8 + 50 * 40 + 20 * 0.4 + 600 * 10 + 400 * 16) / 1e6, 12);
  });

  it('falls back to 2x FAST input for the fast 1h portion when no fast cacheWrite1h is configured', async () => {
    expect(await costOf('x8')).toBeCloseTo((50 * 6 + 20 * 30 + 300 * 7.5 + 200 * 12) / 1e6, 12);
  });

  it('prices a fast row standard when the model has no fast rate configured', async () => {
    expect(await costOf('x9')).toBeCloseTo(await costOf('x1'), 12);
  });

  it('prices Codex priority-tier usage at the exact-id fast rate; default-tier usage stays standard', async () => {
    const conn = await getConnection();
    const rows = await queryRows(
      conn,
      `SELECT cost_usd, speed FROM events WHERE session_id = 'codex-fast-1' AND role = 'assistant' ORDER BY ts`,
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]?.speed).toBeNull();
    expect(Number(rows[0]?.cost_usd)).toBeCloseTo((1000 * 2 + 300 * 10) / 1e6, 12);
    expect(rows[1]?.speed).toBe('fast');
    expect(Number(rows[1]?.cost_usd)).toBeCloseTo((400 * 5 + 100 * 25 + 100 * 1) / 1e6, 12);
    expect(rows[2]?.speed).toBeNull();
    expect(Number(rows[2]?.cost_usd)).toBeCloseTo((200 * 2 + 50 * 10) / 1e6, 12);
  });

  const costWhere = async (where: string): Promise<number> => {
    const conn = await getConnection();
    const rows = await queryRows(conn, `SELECT cost_usd FROM events WHERE ${where}`);
    expect(rows).toHaveLength(1);
    return Number(rows[0]?.cost_usd);
  };

  it('lets a local provider override the exact-id model rate (cost 0)', async () => {
    expect(await costWhere("session_id = 'pricing-pi-1' AND provider = 'lmstudio'")).toBe(0);
  });

  it('falls through to the model chain for an unknown provider', async () => {
    const gateway = await costWhere("session_id = 'pricing-pi-1' AND provider = 'custom-gateway'");
    expect(gateway).toBeCloseTo((100 * 30) / 1e6, 12);
    expect(gateway).toBeCloseTo(await costOf('x1'), 12);
  });
});

process.on('exit', () => {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {}
});
