import { existsSync, readFileSync, statSync } from 'node:fs';
import type { FastRates, FetchedPricing, ModelRates, PricingConfig } from '@claudescope/shared';
import { DEFAULT_PRICING_PATH, FETCHED_PRICING_PATH, PRICING_PATH } from '../../config.js';

const RATE_FIELDS = ['input', 'output', 'cacheWrite', 'cacheRead'] as const;

function rateOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function fastRatesOrNull(value: unknown): FastRates | null {
  if (value === null || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const out = {} as FastRates;
  for (const field of RATE_FIELDS) {
    const n = rateOrNull(raw[field]);
    if (n === null) return null;
    out[field] = n;
  }
  const cacheWrite1h = rateOrNull(raw.cacheWrite1h);
  if (cacheWrite1h !== null) out.cacheWrite1h = cacheWrite1h;
  return out;
}

function ratesOrNull(value: unknown): ModelRates | null {
  if (value === null || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const out = {} as ModelRates;
  for (const field of RATE_FIELDS) {
    const n = rateOrNull(raw[field]);
    if (n === null) return null;
    out[field] = n;
  }
  const window = raw.contextWindow;
  if (typeof window === 'number' && Number.isInteger(window) && window > 0) out.contextWindow = window;
  const cacheWrite1h = rateOrNull(raw.cacheWrite1h);
  if (cacheWrite1h !== null) out.cacheWrite1h = cacheWrite1h;
  const fast = fastRatesOrNull(raw.fast);
  if (fast !== null) out.fast = fast;
  return out;
}

export function contextWindowFor(model: string | null | undefined, pricing: PricingConfig): number | undefined {
  if (!model) return undefined;
  const exact = pricing.models[model]?.contextWindow;
  if (exact !== undefined) return exact;
  const id = model.toLowerCase();
  for (const [family, rates] of Object.entries(pricing.families ?? {})) {
    if (rates.contextWindow !== undefined && id.includes(family.toLowerCase())) return rates.contextWindow;
  }
  return undefined;
}

export function ratesFor(model: string, pricing: PricingConfig): ModelRates {
  const exact = pricing.models[model];
  if (exact) return exact;
  const id = model.toLowerCase();
  for (const [family, rates] of Object.entries(pricing.families ?? {})) {
    if (id.includes(family.toLowerCase())) return rates;
  }
  return pricing.default;
}

function sanitizeTable(
  table: Record<string, unknown> | undefined,
  label: string,
  dropped: string[],
): Record<string, ModelRates> {
  const out: Record<string, ModelRates> = {};
  for (const [key, value] of Object.entries(table ?? {})) {
    const rates = ratesOrNull(value);
    if (rates) out[key] = rates;
    else dropped.push(`${label}.${key}`);
  }
  return out;
}

function sanitizeConfig(raw: PricingConfig, sourcePath: string): PricingConfig {
  const dropped: string[] = [];
  const models = sanitizeTable(raw.models as unknown as Record<string, unknown>, 'models', dropped);
  const families = sanitizeTable(raw.families as unknown as Record<string, unknown>, 'families', dropped);
  const providers = sanitizeTable(raw.providers as unknown as Record<string, unknown>, 'providers', dropped);

  const fallback = {} as ModelRates;
  for (const field of RATE_FIELDS) {
    const n = rateOrNull((raw.default as unknown as Record<string, unknown> | undefined)?.[field]);
    if (n === null) dropped.push(`default.${field} (treated as 0)`);
    fallback[field] = n ?? 0;
  }
  const cacheWrite1h = rateOrNull((raw.default as unknown as Record<string, unknown> | undefined)?.cacheWrite1h);
  if (cacheWrite1h !== null) fallback.cacheWrite1h = cacheWrite1h;
  const fast = fastRatesOrNull((raw.default as unknown as Record<string, unknown> | undefined)?.fast);
  if (fast !== null) fallback.fast = fast;

  if (dropped.length > 0) {
    console.warn(
      `[pricing] ignoring unusable rate(s) in ${sourcePath}: ${dropped.join(', ')} — ` +
        'rates must be finite non-negative numbers (USD per 1M tokens)',
    );
  }

  return {
    ...(raw.schemaVersion !== undefined ? { schemaVersion: raw.schemaVersion } : {}),
    models,
    families,
    providers,
    default: fallback,
  };
}

const ABSENT = -1;

interface CacheKey {
  baseMtime: number;
  fetchedMtime: number;
}

let cached: { key: CacheKey; config: PricingConfig } | null = null;

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return ABSENT;
  }
}

function readFetched(path: string): FetchedPricing | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as FetchedPricing;
    if (parsed && typeof parsed === 'object' && parsed.models && typeof parsed.models === 'object') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function loadPricing(): PricingConfig {
  const basePath = existsSync(PRICING_PATH) ? PRICING_PATH : DEFAULT_PRICING_PATH;
  const key: CacheKey = {
    baseMtime: mtimeOf(basePath),
    fetchedMtime: mtimeOf(FETCHED_PRICING_PATH),
  };

  if (cached && cached.key.baseMtime === key.baseMtime && cached.key.fetchedMtime === key.fetchedMtime) {
    return cached.config;
  }

  // Rates are interpolated directly into SQL.
  const base = sanitizeConfig(
    JSON.parse(readFileSync(basePath, 'utf8')) as PricingConfig,
    basePath,
  );

  let config = base;
  if (key.fetchedMtime !== ABSENT) {
    const fetched = readFetched(FETCHED_PRICING_PATH);
    if (fetched) {
      const overlay = sanitizeTable(
        fetched.models as unknown as Record<string, unknown>,
        'fetched.models',
        [],
      );
      const models = { ...base.models, ...overlay };
      for (const [id, rates] of Object.entries(base.models)) {
        if (rates.contextWindow !== undefined && id in overlay) {
          models[id] = { ...models[id]!, contextWindow: rates.contextWindow };
        }
        if (rates.fast !== undefined && id in overlay) {
          models[id] = { ...models[id]!, fast: rates.fast };
        }
      }
      config = { ...base, models };
    }
  }

  cached = { key, config };
  return config;
}
