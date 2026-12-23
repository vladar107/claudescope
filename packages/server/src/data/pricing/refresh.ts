import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FastRates, FetchedPricing, ModelRates } from '@claudescope/shared';
import {
  FETCHED_PRICING_PATH,
  LITELLM_PRICING_URL,
  STATE_FILE_MODE,
  ensureStateDir,
} from '../../config.js';

const ALLOWED_PROVIDERS = new Set([
  'anthropic',
  'openai',
  'gemini',
  'xai',
  'mistral',
  'deepseek',
]);

const CHAT_MODES = new Set(['chat', 'responses']);

const PER_MTOK = 1_000_000;

const SANITY_CAP = 10_000;

const FETCH_TIMEOUT_MS = 30_000;

interface LiteLLMEntry {
  litellm_provider?: unknown;
  mode?: unknown;
  input_cost_per_token?: unknown;
  output_cost_per_token?: unknown;
  cache_creation_input_token_cost?: unknown;
  cache_creation_input_token_cost_above_1hr?: unknown;
  cache_read_input_token_cost?: unknown;
  max_input_tokens?: unknown;
  input_cost_per_token_priority?: unknown;
  output_cost_per_token_priority?: unknown;
  cache_creation_input_token_cost_priority?: unknown;
  cache_read_input_token_cost_priority?: unknown;
}

function toRate(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const rate = value * PER_MTOK;
  return rate <= SANITY_CAP ? rate : null;
}

function toCacheRate(value: unknown): number | null {
  if (value === undefined || value === null) return 0;
  return toRate(value);
}

function toOptionalRate(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  return toRate(value) ?? undefined;
}

function toWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function mapPriorityRates(
  entry: LiteLLMEntry,
  base: { input: number; cacheWrite: number; cacheRead: number },
): FastRates | undefined {
  const input = toRate(entry.input_cost_per_token_priority);
  const output = toRate(entry.output_cost_per_token_priority);
  if (input === null || output === null) return undefined;
  const ratio = base.input > 0 ? input / base.input : 1;

  const priorityCacheRate = (value: unknown, baseRate: number): number | null =>
    value === undefined || value === null ? baseRate * ratio : toRate(value);
  const cacheWrite = priorityCacheRate(entry.cache_creation_input_token_cost_priority, base.cacheWrite);
  const cacheRead = priorityCacheRate(entry.cache_read_input_token_cost_priority, base.cacheRead);
  if (cacheWrite === null || cacheRead === null) return undefined;

  return { input, output, cacheWrite, cacheRead };
}

export function mapLiteLLM(json: unknown): Record<string, ModelRates> {
  const out: Record<string, ModelRates> = {};
  if (typeof json !== 'object' || json === null) return out;

  for (const [id, raw] of Object.entries(json as Record<string, unknown>)) {
    if (id === 'sample_spec') continue;
    if (id.includes('/')) continue;
    if (typeof raw !== 'object' || raw === null) continue;

    const entry = raw as LiteLLMEntry;
    if (typeof entry.litellm_provider !== 'string' || !ALLOWED_PROVIDERS.has(entry.litellm_provider)) {
      continue;
    }
    if (typeof entry.mode !== 'string' || !CHAT_MODES.has(entry.mode)) continue;

    const input = toRate(entry.input_cost_per_token);
    const output = toRate(entry.output_cost_per_token);
    const cacheWrite = toCacheRate(entry.cache_creation_input_token_cost);
    const cacheRead = toCacheRate(entry.cache_read_input_token_cost);
    if (input === null || output === null || cacheWrite === null || cacheRead === null) {
      continue;
    }

    const contextWindow = toWindow(entry.max_input_tokens);
    const cacheWrite1h = toOptionalRate(entry.cache_creation_input_token_cost_above_1hr);
    const fast = mapPriorityRates(entry, { input, cacheWrite, cacheRead });
    out[id] = {
      input,
      output,
      cacheWrite,
      cacheRead,
      ...(contextWindow ? { contextWindow } : {}),
      ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
      ...(fast ? { fast } : {}),
    };
  }

  return out;
}

export function validateFetched(models: Record<string, ModelRates>): void {
  const ids = Object.keys(models);
  const hasAnthropic = ids.some((id) => id.startsWith('claude'));
  const hasOpenai = ids.some((id) => /^(gpt|o\d|chatgpt|codex)/.test(id));
  if (!hasAnthropic || !hasOpenai) {
    const missing = [!hasAnthropic && 'anthropic', !hasOpenai && 'openai'].filter(Boolean).join(', ');
    throw new Error(
      `Fetched pricing failed validation: no ${missing} model survived mapping ` +
        `(${ids.length} model(s) total). LiteLLM schema may have drifted.`,
    );
  }
}

function readPreviousModels(path: string): Record<string, ModelRates> {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as FetchedPricing;
    return parsed?.models ?? {};
  } catch {
    return {};
  }
}

function fastRatesEqual(a: FastRates | undefined, b: FastRates | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.input === b.input &&
    a.output === b.output &&
    a.cacheWrite === b.cacheWrite &&
    a.cacheRead === b.cacheRead &&
    a.cacheWrite1h === b.cacheWrite1h
  );
}

function countChanged(
  next: Record<string, ModelRates>,
  prev: Record<string, ModelRates>,
): number {
  let changed = 0;
  for (const [id, rates] of Object.entries(next)) {
    const before = prev[id];
    if (
      !before ||
      before.input !== rates.input ||
      before.output !== rates.output ||
      before.cacheWrite !== rates.cacheWrite ||
      before.cacheRead !== rates.cacheRead ||
      before.cacheWrite1h !== rates.cacheWrite1h ||
      !fastRatesEqual(before.fast, rates.fast)
    ) {
      changed += 1;
    }
  }
  return changed;
}

export async function refreshPricing(): Promise<{
  fetchedAt: string;
  modelCount: number;
  changed: number;
  path: string;
}> {
  const res = await fetch(LITELLM_PRICING_URL, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Pricing fetch failed: ${res.status} ${res.statusText}`);
  }

  const json: unknown = await res.json();
  const models = mapLiteLLM(json);
  validateFetched(models);

  const prev = readPreviousModels(FETCHED_PRICING_PATH);
  const changed = countChanged(models, prev);

  const fetchedAt = new Date().toISOString();
  const snapshot: FetchedPricing = { fetchedAt, models };

  ensureStateDir(dirname(FETCHED_PRICING_PATH));
  const tmp = join(dirname(FETCHED_PRICING_PATH), `.pricing.fetched.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: STATE_FILE_MODE });
  renameSync(tmp, FETCHED_PRICING_PATH);

  return { fetchedAt, modelCount: Object.keys(models).length, changed, path: FETCHED_PRICING_PATH };
}
