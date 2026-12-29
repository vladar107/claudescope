import type { DuckDBConnection } from '@duckdb/node-api';
import type { PricingConfig } from '@claudescope/shared';
import { sqlString } from '../../db/duckdb.js';

const RATE_FIELDS = [
  ['input', 'input', 'input_tokens'],
  ['output', 'output', 'output_tokens'],
  ['cacheWrite', 'cache_write', 'cache_write_tokens'],
  ['cacheRead', 'cache_read', 'cache_read_tokens'],
] as const satisfies readonly (readonly [keyof PricingConfig['models'][string], string, string])[];

const FAST_RATE_COLUMNS = {
  input: 'fast_input',
  output: 'fast_output',
  cacheWrite: 'fast_cache_write',
  cacheRead: 'fast_cache_read',
} as const satisfies Record<(typeof RATE_FIELDS)[number][0], string>;

export const EVENTS_ALIAS = 'ev';

export const RATES_ALIAS = 'pr';

export const PRICED_MODEL = `COALESCE(${EVENTS_ALIAS}.pricing_model, ${EVENTS_ALIAS}.model)`;

// loadPricing returns the same object until a rates file changes.
const syncedPricing = new WeakMap<DuckDBConnection, PricingConfig>();

export async function syncPricingTable(conn: DuckDBConnection, pricing: PricingConfig): Promise<void> {
  if (syncedPricing.get(conn) === pricing) return;
  syncedPricing.delete(conn);
  await writePricingTable(conn, pricing);
  syncedPricing.set(conn, pricing);
}

async function writePricingTable(conn: DuckDBConnection, pricing: PricingConfig): Promise<void> {
  await conn.run('DROP TABLE IF EXISTS pricing_rates');
  await conn.run(`
    CREATE TABLE pricing_rates (
      model               VARCHAR PRIMARY KEY,
      input               DOUBLE,
      output              DOUBLE,
      cache_write         DOUBLE,
      cache_read          DOUBLE,
      cache_write_1h      DOUBLE,
      fast_input          DOUBLE,
      fast_output         DOUBLE,
      fast_cache_write    DOUBLE,
      fast_cache_read     DOUBLE,
      fast_cache_write_1h DOUBLE
    )
  `);

  const rows = Object.entries(pricing.models);
  if (rows.length === 0) return;
  const values = rows
    .map(
      ([model, r]) =>
        `(${sqlString(model)}, ${r.input}, ${r.output}, ${r.cacheWrite}, ${r.cacheRead}, ${r.cacheWrite1h ?? 'NULL'}, ` +
        `${r.fast?.input ?? 'NULL'}, ${r.fast?.output ?? 'NULL'}, ${r.fast?.cacheWrite ?? 'NULL'}, ` +
        `${r.fast?.cacheRead ?? 'NULL'}, ${r.fast?.cacheWrite1h ?? 'NULL'})`,
    )
    .join(', ');
  await conn.run(`INSERT INTO pricing_rates VALUES ${values}`);
}

function effective1hRate(rates: PricingConfig['models'][string]): number {
  return rates.cacheWrite1h ?? 2 * rates.input;
}

function cacheWrite1hRateExpr(pricing: PricingConfig): string {
  const familyCases: string[] = [];
  for (const [family, rates] of Object.entries(pricing.families ?? {})) {
    const pat = sqlString(`%${family.toLowerCase()}%`);
    familyCases.push(`WHEN lower(${PRICED_MODEL}) LIKE ${pat} THEN ${effective1hRate(rates)}`);
  }
  const familyExpr =
    familyCases.length > 0
      ? `CASE ${familyCases.join(' ')} ELSE ${effective1hRate(pricing.default)} END`
      : `${effective1hRate(pricing.default)}`;
  const standardExactExpr = `COALESCE(${RATES_ALIAS}.cache_write_1h, ${RATES_ALIAS}.input * 2)`;
  const standardModelExpr = `COALESCE(${standardExactExpr}, ${familyExpr})`;
  const fastExactExpr = `COALESCE(${RATES_ALIAS}.fast_cache_write_1h, ${RATES_ALIAS}.fast_input * 2)`;
  const speedAwareModelExpr = `CASE WHEN ${EVENTS_ALIAS}.speed = 'fast' THEN COALESCE(${fastExactExpr}, ${standardModelExpr}) ELSE ${standardModelExpr} END`;

  const providerCases: string[] = [];
  for (const [id, rates] of Object.entries(pricing.providers ?? {})) {
    const pat = sqlString(id.toLowerCase());
    providerCases.push(`WHEN lower(${EVENTS_ALIAS}.provider) = ${pat} THEN ${effective1hRate(rates)}`);
  }
  return providerCases.length > 0
    ? `CASE ${providerCases.join(' ')} ELSE ${speedAwareModelExpr} END`
    : speedAwareModelExpr;
}

export function buildCostExpr(pricing: PricingConfig): string {
  const rateExpr = (field: keyof PricingConfig['models'][string], column: string): string => {
    const cases: string[] = [];
    for (const [family, rates] of Object.entries(pricing.families ?? {})) {
      const pat = sqlString(`%${family.toLowerCase()}%`);
      cases.push(`WHEN lower(${PRICED_MODEL}) LIKE ${pat} THEN ${rates[field]}`);
    }
    const familyExpr =
      cases.length > 0 ? `CASE ${cases.join(' ')} ELSE ${pricing.default[field]} END` : `${pricing.default[field]}`;
    const standardModelExpr = `COALESCE(${RATES_ALIAS}.${column}, ${familyExpr})`;
    const fastColumn = field in FAST_RATE_COLUMNS ? FAST_RATE_COLUMNS[field as keyof typeof FAST_RATE_COLUMNS] : null;
    const modelExpr = fastColumn
      ? `CASE WHEN ${EVENTS_ALIAS}.speed = 'fast' THEN COALESCE(${RATES_ALIAS}.${fastColumn}, ${standardModelExpr}) ELSE ${standardModelExpr} END`
      : standardModelExpr;
    const providerCases: string[] = [];
    for (const [id, rates] of Object.entries(pricing.providers ?? {})) {
      const pat = sqlString(id.toLowerCase());
      providerCases.push(`WHEN lower(${EVENTS_ALIAS}.provider) = ${pat} THEN ${rates[field]}`);
    }
    return providerCases.length > 0
      ? `CASE ${providerCases.join(' ')} ELSE ${modelExpr} END`
      : modelExpr;
  };

  const terms = RATE_FIELDS.filter(([field]) => field !== 'cacheWrite').map(
    ([field, column, tokenCol]) => `COALESCE(${EVENTS_ALIAS}.${tokenCol}, 0) * ${rateExpr(field, column)}`,
  );

  const cacheWriteTotal = `COALESCE(${EVENTS_ALIAS}.cache_write_tokens, 0)`;
  const cacheWrite1hTokens = `LEAST(COALESCE(${EVENTS_ALIAS}.cache_write_1h_tokens, 0), ${cacheWriteTotal})`;
  terms.push(`(${cacheWriteTotal} - ${cacheWrite1hTokens}) * ${rateExpr('cacheWrite', 'cache_write')}`);
  terms.push(`${cacheWrite1hTokens} * ${cacheWrite1hRateExpr(pricing)}`);

  return `
    (
      ${terms.join(' +\n      ')}
    ) / 1000000.0`;
}
