import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const work = mkdtempSync(join(tmpdir(), 'claudescope-pricing-'));
const fetchedPath = join(work, 'pricing.fetched.json');
process.env.FETCHED_PRICING_PATH = fetchedPath;

const { mapLiteLLM, validateFetched, refreshPricing } = await import('../src/data/pricing-refresh.js');

const LITELLM = {
  sample_spec: {
    input_cost_per_token: 0.0,
    output_cost_per_token: 0.0,
    litellm_provider: 'one of https://docs.litellm.ai/docs/providers',
    mode: 'chat',
  },
  'claude-sonnet-4-5': {
    litellm_provider: 'anthropic',
    mode: 'chat',
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
    cache_creation_input_token_cost: 3.75e-6,
    cache_creation_input_token_cost_above_1hr: 6e-6,
    cache_read_input_token_cost: 0.3e-6,
    max_input_tokens: 200000,
  },
  'claude-haiku-4-5': {
    litellm_provider: 'anthropic',
    mode: 'chat',
    input_cost_per_token: 1e-6,
    output_cost_per_token: 5e-6,
    max_input_tokens: '200k',
  },
  'gpt-5': {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 10e-6,
    cache_read_input_token_cost: 0.125e-6,
    cache_creation_input_token_cost: null,
  },
  'gpt-5-codex': {
    litellm_provider: 'openai',
    mode: 'responses',
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 10e-6,
    cache_creation_input_token_cost: 0.5e-6,
    input_cost_per_token_priority: 2.5e-6,
    output_cost_per_token_priority: 20e-6,
    cache_read_input_token_cost_priority: 0.25e-6,
  },
  'gemini/gemini-2.5-pro': {
    litellm_provider: 'gemini',
    mode: 'chat',
    input_cost_per_token: 1.25e-6,
    output_cost_per_token: 10e-6,
  },
  'bedrock-claude': {
    litellm_provider: 'bedrock',
    mode: 'chat',
    input_cost_per_token: 3e-6,
    output_cost_per_token: 15e-6,
  },
  'text-embedding-3-small': {
    litellm_provider: 'openai',
    mode: 'embedding',
    input_cost_per_token: 0.02e-6,
    output_cost_per_token: 0,
  },
  'mistral-broken': {
    litellm_provider: 'mistral',
    mode: 'chat',
    input_cost_per_token: 2e-6,
  },
  'xai-absurd': {
    litellm_provider: 'xai',
    mode: 'chat',
    input_cost_per_token: 0.010001,
    output_cost_per_token: 1e-6,
  },
};

describe('mapLiteLLM', () => {
  const rates = mapLiteLLM(LITELLM);

  it('maps per-token to per-MTok and keeps all four rates', () => {
    expect(rates['claude-sonnet-4-5']).toEqual({
      input: 3,
      output: 15,
      cacheWrite: 3.75,
      cacheRead: 0.3,
      contextWindow: 200000,
      cacheWrite1h: 6,
    });
  });

  it('leaves the window out (not the entry) when max_input_tokens is unusable', () => {
    expect(rates['claude-haiku-4-5']).toEqual({ input: 1, output: 5, cacheWrite: 0, cacheRead: 0 });
    expect('contextWindow' in rates['gpt-5']!).toBe(false);
  });

  it('leaves cacheWrite1h out (not the entry) when the source has no above-1hr cost', () => {
    expect('cacheWrite1h' in rates['claude-haiku-4-5']!).toBe(false);
  });

  it('defaults missing/null cache fields to 0', () => {
    expect(rates['gpt-5']).toEqual({ input: 1.25, output: 10, cacheWrite: 0, cacheRead: 0.125 });
  });

  it('keeps responses-mode models (e.g. Codex)', () => {
    expect(rates['gpt-5-codex']).toEqual({
      input: 1.25,
      output: 10,
      cacheWrite: 0.5,
      cacheRead: 0,
      fast: { input: 2.5, output: 20, cacheWrite: 1, cacheRead: 0.25 },
    });
  });

  it('maps *_priority fields into fast, falling back to the base-rate ratio for an unpublished priority cache rate', () => {
    expect(rates['gpt-5-codex']?.fast).toEqual({ input: 2.5, output: 20, cacheWrite: 1, cacheRead: 0.25 });
  });

  it('leaves fast out entirely when the source has no priority rates', () => {
    expect('fast' in rates['claude-sonnet-4-5']!).toBe(false);
    expect('fast' in rates['gpt-5']!).toBe(false);
  });

  it('skips provider-prefixed duplicate keys', () => {
    expect(rates['gemini/gemini-2.5-pro']).toBeUndefined();
  });

  it('skips non-allowlisted providers', () => {
    expect(rates['bedrock-claude']).toBeUndefined();
  });

  it('skips non-chat modes', () => {
    expect(rates['text-embedding-3-small']).toBeUndefined();
  });

  it('skips malformed entries (missing output cost) without throwing', () => {
    expect(rates['mistral-broken']).toBeUndefined();
  });

  it('skips sanity-cap violations', () => {
    expect(rates['xai-absurd']).toBeUndefined();
  });

  it('ignores the sample_spec key', () => {
    expect(rates.sample_spec).toBeUndefined();
  });
});

describe('validateFetched', () => {
  it('passes when both anthropic and openai survive', () => {
    expect(() => validateFetched(mapLiteLLM(LITELLM))).not.toThrow();
  });

  it('throws when no anthropic model survives', () => {
    expect(() => validateFetched({ 'gpt-5': { input: 1, output: 2, cacheWrite: 0, cacheRead: 0 } })).toThrow(
      /anthropic/,
    );
  });

  it('throws when no openai model survives', () => {
    expect(() =>
      validateFetched({ 'claude-sonnet-4-5': { input: 1, output: 2, cacheWrite: 0, cacheRead: 0 } }),
    ).toThrow(/openai/);
  });
});

describe('refreshPricing', () => {
  const ok = (body: unknown) =>
    ({ ok: true, status: 200, statusText: 'OK', json: async () => body }) as unknown as Response;

  beforeEach(() => {
    if (existsSync(fetchedPath)) rmSync(fetchedPath);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes a FetchedPricing snapshot with fetchedAt + models', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(LITELLM)));

    const result = await refreshPricing();
    expect(result.path).toBe(fetchedPath);
    expect(result.modelCount).toBe(4);
    expect(result.changed).toBe(4);

    const snapshot = JSON.parse(readFileSync(fetchedPath, 'utf8'));
    expect(typeof snapshot.fetchedAt).toBe('string');
    expect(snapshot.fetchedAt).toBe(result.fetchedAt);
    expect(snapshot.models['claude-sonnet-4-5']).toEqual({
      input: 3,
      output: 15,
      cacheWrite: 3.75,
      cacheRead: 0.3,
      contextWindow: 200000,
      cacheWrite1h: 6,
    });
  });

  it('counts only changed rates on a second run', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(LITELLM)));
    await refreshPricing();

    const altered = {
      ...LITELLM,
      'gpt-5': { ...LITELLM['gpt-5'], output_cost_per_token: 20e-6 },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ok(altered)));

    const result = await refreshPricing();
    expect(result.changed).toBe(1);
    expect(result.modelCount).toBe(4);
  });

  it('counts a change when only the 1h cache-write rate is added or removed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(LITELLM)));
    await refreshPricing();

    const withoutAbove1hr = {
      ...LITELLM,
      'claude-sonnet-4-5': {
        ...LITELLM['claude-sonnet-4-5'],
        cache_creation_input_token_cost_above_1hr: undefined,
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ok(withoutAbove1hr)));

    const result = await refreshPricing();
    expect(result.changed).toBe(1);
  });

  it('counts a change when only the fast (priority) rates are added or removed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(LITELLM)));
    await refreshPricing();

    const withoutPriority = {
      ...LITELLM,
      'gpt-5-codex': {
        ...LITELLM['gpt-5-codex'],
        input_cost_per_token_priority: undefined,
        output_cost_per_token_priority: undefined,
        cache_read_input_token_cost_priority: undefined,
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ok(withoutPriority)));

    const result = await refreshPricing();
    expect(result.changed).toBe(1);
  });

  it('leaves an existing snapshot untouched when the fetch is invalid', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok(LITELLM)));
    await refreshPricing();
    const before = readFileSync(fetchedPath, 'utf8');

    vi.stubGlobal('fetch', vi.fn(async () => ok({ sample_spec: {} })));
    await expect(refreshPricing()).rejects.toThrow();

    expect(readFileSync(fetchedPath, 'utf8')).toBe(before);
  });

  it('throws and writes nothing on a non-OK response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503, statusText: 'Service Unavailable' }) as Response),
    );
    await expect(refreshPricing()).rejects.toThrow(/503/);
    expect(existsSync(fetchedPath)).toBe(false);
  });
});

process.on('exit', () => {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {}
});
