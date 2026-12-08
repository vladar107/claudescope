/**
 * Tests for the layered pricing loader and the cost join.
 *
 * Two parts:
 *  - loadPricing precedence + mtime-keyed cache invalidation, driven by temp
 *    PRICING_PATH / FETCHED_PRICING_PATH files (env set before the module under
 *    test imports, since config.ts reads env at import time).
 *  - an end-to-end cost check: a synthetic Claude transcript is indexed into a
 *    throwaway DuckDB, and per-event `cost_usd` is verified against an exact-id
 *    join rate, a family fallback, and the default fallback.
 *
 * No network, no real ~/.claude* dirs.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { PricingConfig } from '@claudescope/shared';

// --- temp locations (decided before any server module is imported) ----------
const work = mkdtempSync(join(tmpdir(), 'claudescope-pricing-merge-'));
const pricingPath = join(work, 'pricing.json');
const fetchedPath = join(work, 'pricing.fetched.json');
const projectsDir = join(work, 'projects');
const dbPath = join(work, 'index.duckdb');

process.env.PRICING_PATH = pricingPath;
process.env.FETCHED_PRICING_PATH = fetchedPath;
process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.CODEX_SESSIONS_DIR = join(work, 'codex-empty');
process.env.JUNIE_SESSIONS_DIR = join(work, 'junie-empty');
process.env.PI_SESSIONS_DIR = join(work, 'pi-empty');
process.env.OPENCODE_DATA_DIR = join(work, 'opencode-empty');
process.env.COPILOT_SESSIONS_DIR = join(work, 'copilot-empty');
process.env.ANTIGRAVITY_CLI_DIR = join(work, 'antigravity-empty');
process.env.ANTIGRAVITY_DIR = join(work, 'antigravity-empty-desktop');
process.env.GROK_SESSIONS_DIR = join(work, 'grok-empty');
process.env.FREEHAND_SESSIONS_DIR = join(work, 'freehand-empty');
process.env.DUCKDB_PATH = dbPath;
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.REINDEX_INTERVAL_MS = '0';
process.env.PRICING_REFRESH_INTERVAL_MS = '0';

/** A base pricing config with one exact model, families, and a default. */
const BASE: PricingConfig = {
  models: {
    'claude-opus-4-8': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
    'only-in-base': { input: 9, output: 9, cacheWrite: 9, cacheRead: 9 },
    // A user-set window on an exact id: LiteLLM's rates for it still win.
    'claude-opus-4-1[1m]': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5, contextWindow: 1000000 },
    // An explicit 1-hour cache-write rate (not 2x its own input: 20*2=40, this
    // is 45), to prove it wins over the fallback.
    'claude-cache1h-explicit': { input: 20, output: 100, cacheWrite: 25, cacheRead: 2, cacheWrite1h: 45 },
    // Same numbers as the shipped Opus 5.5 fast block, incl. an explicit fast
    // cacheWrite1h (16 — the no-1h-configured sibling below covers the fallback
    // path where the configured and fallback rates actually differ).
    'claude-opus-5-5': {
      input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5,
      fast: { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.4, cacheWrite1h: 16 },
    },
    // A fast block with NO cacheWrite1h configured, to prove the 1h fallback is
    // 2x FAST input (12), not 2x the model's standard input (8).
    'claude-fast-no1h': {
      input: 4, output: 20, cacheWrite: 5, cacheRead: 0.4,
      fast: { input: 6, output: 30, cacheWrite: 7.5, cacheRead: 0.6 },
    },
    // A Codex/OpenAI-shaped exact id with a fast (priority-tier) block, used by
    // the Codex toggling test below.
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

/**
 * Force a file's mtime forward to a strictly-increasing value so the loader's
 * mtime-keyed cache busts even when two rewrites land in the same millisecond.
 */
let mtimeTick = Math.floor(Date.now() / 1000);
const bumpMtime = (path: string): void => {
  mtimeTick += 2;
  utimesSync(path, mtimeTick, mtimeTick);
};

const { loadPricing, contextWindowFor } = await import('../src/data/pricing.js');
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
        // overrides the base exact id
        'claude-opus-4-8': { input: 20, output: 100, cacheWrite: 25, cacheRead: 2 },
        // a model only the fetched layer knows about
        'gpt-5-codex': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0 },
      },
    });

    const cfg = loadPricing();
    // fetched wins on the shared id
    expect(cfg.models['claude-opus-4-8']).toEqual({ input: 20, output: 100, cacheWrite: 25, cacheRead: 2 });
    // base-only model survives the merge
    expect(cfg.models['only-in-base']).toEqual(BASE.models['only-in-base']);
    // fetched-only model is present
    expect(cfg.models['gpt-5-codex']).toEqual({ input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0 });
    // families/default always come from the base layer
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
        // a hand-edited bad window keeps its rates and just loses the window
        'gpt-5': { input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0, contextWindow: -1 },
        // the feed's rates win, the user's window on the same id survives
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
    // no exact id: the date-suffixed opus id resolves through the family
    expect(contextWindowFor('claude-opus-4-1-20250805', cfg)).toBe(200000);
    // a family without a window is not a match; the default has no window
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

    // Rewrite with new rates and bump mtime again → reload must reflect them.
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
        // an unusable 1h rate keeps every other rate and just drops that field.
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
        // an unusable fast rate (negative cacheRead) keeps every other rate and
        // just drops the whole `fast` block, same rule as cacheWrite1h above.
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
    // LiteLLM has no Claude fast rates, so a fetched rate update for this id
    // never carries a `fast` block — the base layer's must survive the merge,
    // the same way a user-set contextWindow does.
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
    // The v3 shipped default carries a `providers` layer (local runtimes zero-rated).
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
      // no schemaVersion → treated as v0
      models: {
        'shared-model': { input: 99, output: 99, cacheWrite: 99, cacheRead: 99 },
        'user-only': { input: 1, output: 1, cacheWrite: 1, cacheRead: 1 },
      },
      families: { opus: { input: 100, output: 100, cacheWrite: 100, cacheRead: 100 } },
      default: { input: 42, output: 42, cacheWrite: 42, cacheRead: 42 },
    };
    writeJson(userPath, legacyUser);

    reconcilePricingConfig(userPath, defaultPath);

    // The previous file is backed up verbatim.
    expect(JSON.parse(readFileSync(`${userPath}.bak`, 'utf8'))).toEqual(legacyUser);

    const merged = JSON.parse(readFileSync(userPath, 'utf8'));
    expect(merged.schemaVersion).toBe(PRICING_SCHEMA_VERSION);
    // User edits win on shared keys…
    expect(merged.models['shared-model']).toEqual(legacyUser.models['shared-model']);
    expect(merged.families.opus).toEqual(legacyUser.families.opus);
    expect(merged.default).toEqual(legacyUser.default);
    // …user-only keys survive…
    expect(merged.models['user-only']).toEqual(legacyUser.models['user-only']);
    // …and new shipped keys are added.
    expect(merged.models['shipped-only']).toEqual(SHIPPED.models['shipped-only']);
    expect(merged.families.newfam).toEqual(SHIPPED.families.newfam);
  });

  it('adds the shipped providers set when migrating a v2 copy that predates providers', () => {
    // A v2 user copy from before the `providers` layer existed → the migration
    // must fold in the shipped providers (the local-runtime zero-rate table).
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
    // User edits still win where they overlap…
    expect(merged.models['shared-model']).toEqual(v2User.models['shared-model']);
    // …and the shipped providers layer is now present and zero-rated.
    expect(merged.providers.lmstudio).toEqual({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
  });

  it('keeps a user-defined provider entry through the merge and still gains shipped ids', () => {
    const withProxy = {
      schemaVersion: 2,
      models: {},
      // A custom provider the user added — must survive the merge verbatim.
      providers: { 'my-proxy': { input: 4, output: 8, cacheWrite: 0, cacheRead: 1 } },
      default: { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
    };
    writeJson(userPath, withProxy);

    reconcilePricingConfig(userPath, defaultPath);

    const merged = JSON.parse(readFileSync(userPath, 'utf8'));
    // The user's custom provider survives untouched…
    expect(merged.providers['my-proxy']).toEqual({ input: 4, output: 8, cacheWrite: 0, cacheRead: 1 });
    // …alongside the shipped ids the migration adds.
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

  const jsonl = (events: unknown[]): string =>
    events.map((e) => JSON.stringify(e)).join('\n') + '\n';

  beforeAll(async () => {
    // Base pricing for the cost test: an exact id, a family substring, a default,
    // plus a `providers` layer zero-rating a local runtime. A provider match must
    // OVERRIDE the whole model chain (exact id / family / default).
    writeJson(pricingPath, {
      ...BASE,
      providers: { lmstudio: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 } },
    });
    bumpMtime(pricingPath);
    // Fetched layer overrides the exact-id rate to prove the join uses it.
    writeJson(fetchedPath, {
      fetchedAt: new Date().toISOString(),
      models: { 'claude-opus-4-8': { input: 30, output: 150, cacheWrite: 0, cacheRead: 0 } },
    });
    bumpMtime(fetchedPath);

    // A pi session exercising provider precedence in the cost CASE: one turn on a
    // local provider (`lmstudio`) and one on an unknown provider (`custom-gateway`),
    // both on `claude-opus-4-8` — a model with a real exact-id rate (fetched 30).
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
        // exact-id match → fetched rate (input 30): 100 * 30 / 1e6 = 0.003
        { ...base, type: 'assistant', uuid: 'x1', parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 100, output_tokens: 0 } } },
        // family match (sonnet, input 3): 100 * 3 / 1e6 = 0.0003
        { ...base, type: 'assistant', uuid: 'x2', parentUuid: 'x1', timestamp: '2026-01-01T10:00:05.000Z', message: { role: 'assistant', model: 'claude-sonnet-4-5-20251001', content: [{ type: 'text', text: 'b' }], usage: { input_tokens: 100, output_tokens: 0 } } },
        // default fallback (input 1): 100 * 1 / 1e6 = 0.0001
        { ...base, type: 'assistant', uuid: 'x3', parentUuid: 'x2', timestamp: '2026-01-01T10:00:10.000Z', message: { role: 'assistant', model: 'some-unknown-model', content: [{ type: 'text', text: 'c' }], usage: { input_tokens: 100, output_tokens: 0 } } },
        // 1h/5m split, explicit cacheWrite1h rate (45): 600 @ cacheWrite (25) + 400 @ cacheWrite1h (45)
        { ...base, type: 'assistant', uuid: 'x4', parentUuid: 'x3', timestamp: '2026-01-01T10:00:15.000Z', message: { role: 'assistant', model: 'claude-cache1h-explicit', content: [{ type: 'text', text: 'd' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 400, ephemeral_5m_input_tokens: 600 } } } },
        // 1h/5m split via the sonnet family (no cacheWrite1h configured): 700 @ cacheWrite (3.75) + 300 @ 2x input (6)
        { ...base, type: 'assistant', uuid: 'x5', parentUuid: 'x4', timestamp: '2026-01-01T10:00:20.000Z', message: { role: 'assistant', model: 'claude-sonnet-4-9-fallback', content: [{ type: 'text', text: 'e' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 300, ephemeral_5m_input_tokens: 700 } } } },
        // legacy shape (no cache_creation breakdown), same model as x4 — proves the
        // cacheWrite1h RATE existing doesn't matter when the row carries no split:
        // the full total prices flat at cacheWrite (25): 500 * 25 / 1e6 = 0.0125
        { ...base, type: 'assistant', uuid: 'x6', parentUuid: 'x5', timestamp: '2026-01-01T10:00:25.000Z', message: { role: 'assistant', model: 'claude-cache1h-explicit', content: [{ type: 'text', text: 'f' }], usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 500 } } },
        // fast row, model WITH a fast rate (Opus 5.5 numbers): input 100 @ 8,
        // output 50 @ 40, cache_read 20 @ 0.4, 1h/5m split 400/600 @ 16/10.
        { ...base, type: 'assistant', uuid: 'x7', parentUuid: 'x6', timestamp: '2026-01-01T10:00:30.000Z', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'g' }], usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 400, ephemeral_5m_input_tokens: 600 }, speed: 'fast' } } },
        // fast row, model with a fast rate but NO configured fast cacheWrite1h:
        // the 1h portion falls back to 2x FAST input (12), not 2x standard input (8).
        { ...base, type: 'assistant', uuid: 'x8', parentUuid: 'x7', timestamp: '2026-01-01T10:00:35.000Z', message: { role: 'assistant', model: 'claude-fast-no1h', content: [{ type: 'text', text: 'h' }], usage: { input_tokens: 50, output_tokens: 20, cache_creation_input_tokens: 500, cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 300 }, speed: 'fast' } } },
        // fast row on a model with NO fast rate at all (claude-opus-4-8, same as
        // x1) — must price exactly like x1, proving speed is ignored gracefully.
        { ...base, type: 'assistant', uuid: 'x9', parentUuid: 'x8', timestamp: '2026-01-01T10:00:40.000Z', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'i' }], usage: { input_tokens: 100, output_tokens: 0, speed: 'fast' } } },
      ]),
    );

    // A Codex rollout toggling the service tier mid-session: default → priority
    // → default, via `thread_settings_applied`. Only the priority-period usage
    // must price at gpt-5-fast-test's fast rates.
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
        // standard: (1000*2 + 300*10) / 1e6 = 0.005
        { type: 'event_msg', timestamp: ts(4), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 300 } }, rate_limits: {} } },
        { type: 'event_msg', timestamp: ts(5), payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'priority' } } },
        { type: 'response_item', timestamp: ts(6), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn two, priority tier' }] } },
        { type: 'response_item', timestamp: ts(7), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok priority' }] } },
        // fast: input 400 (500 - 100 cached) @ 5, output 100 @ 25, cache_read 100 @ 1 → (2000+2500+100)/1e6 = 0.0046
        { type: 'event_msg', timestamp: ts(8), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 100 } }, rate_limits: {} } },
        { type: 'event_msg', timestamp: ts(9), payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'default' } } },
        { type: 'response_item', timestamp: ts(10), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'turn three, back to default' }] } },
        { type: 'response_item', timestamp: ts(11), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok default again' }] } },
        // standard again: (200*2 + 50*10) / 1e6 = 0.0009
        { type: 'event_msg', timestamp: ts(12), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 50 } }, rate_limits: {} } },
      ]),
    );

    const Fastify = (await import('fastify')).default;
    const { reindex } = await import('../src/data/index.js');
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
    // sonnet family: cacheWrite 3.75, no cacheWrite1h → 2 * input (3) = 6.
    expect(await costOf('x5')).toBeCloseTo((700 * 3.75 + 300 * 6) / 1e6, 12);
  });

  it('prices a row with no 1h/5m breakdown entirely at the flat cacheWrite rate', async () => {
    // Same model as x4 (which HAS a cacheWrite1h rate) — proves the split is
    // governed by the row's own data, not by the rate merely existing.
    expect(await costOf('x6')).toBeCloseTo((500 * 25) / 1e6, 12);
  });

  it('prices a Claude fast row (speed=fast) at the exact-id fast rates, including the 1h/5m split', async () => {
    expect(await costOf('x7')).toBeCloseTo((100 * 8 + 50 * 40 + 20 * 0.4 + 600 * 10 + 400 * 16) / 1e6, 12);
  });

  it('falls back to 2x FAST input for the fast 1h portion when no fast cacheWrite1h is configured', async () => {
    // fast.cacheWrite (7.5) for the 5m portion; 2 * fast.input (6) = 12 for 1h.
    expect(await costOf('x8')).toBeCloseTo((50 * 6 + 20 * 30 + 300 * 7.5 + 200 * 12) / 1e6, 12);
  });

  it('prices a fast row standard when the model has no fast rate configured', async () => {
    // claude-opus-4-8 has no `fast` block — speed=fast must be ignored, pricing
    // exactly as x1 (same model, same tokens, no speed field at all).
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
    // `lmstudio` is zero-rated in `providers`; the turn is on `claude-opus-4-8`,
    // which has a real exact-id rate (fetched 30) — the provider match must win.
    expect(await costWhere("session_id = 'pricing-pi-1' AND provider = 'lmstudio'")).toBe(0);
  });

  it('falls through to the model chain for an unknown provider', async () => {
    // `custom-gateway` isn't listed → the CASE falls through to the model chain,
    // pricing by the exact-id rate exactly like the NULL-provider Claude turn x1
    // (same model + 100 input tokens).
    const gateway = await costWhere("session_id = 'pricing-pi-1' AND provider = 'custom-gateway'");
    expect(gateway).toBeCloseTo((100 * 30) / 1e6, 12);
    expect(gateway).toBeCloseTo(await costOf('x1'), 12);
  });
});

// Best-effort cleanup of the temp dir after the suite.
process.on('exit', () => {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    // ignore
  }
});
