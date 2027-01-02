import type { DuckDBConnection } from '@duckdb/node-api';
import type { PricingConfig } from '@claudescope/shared';
import { sqlString } from '../../db/duckdb.js';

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

type Rates = PricingConfig['default'];

const ratesSql = (rates: Rates): string =>
  `[${rates.input}, ${rates.output}, ${rates.cacheRead}, ${rates.cacheWrite}, ${rates.cacheWrite1h ?? 2 * rates.input}]::DOUBLE[]`;

const ratesColumnsSql = (prefix: string): string => {
  const column = (name: string): string => `${RATES_ALIAS}.${prefix}${name}`;
  const cacheWrite1h = `COALESCE(${column('cache_write_1h')}, ${column('input')} * 2)`;
  return `[${[column('input'), column('output'), column('cache_read'), column('cache_write'), cacheWrite1h].join(', ')}]`;
};

/** The rates of an event, in the order of `ratesSql`. */
function eventRatesSql(pricing: PricingConfig): string {
  const providers = Object.entries(pricing.providers ?? {}).map(
    ([id, rates]) => `WHEN lower(${EVENTS_ALIAS}.provider) = ${sqlString(id.toLowerCase())} THEN ${ratesSql(rates)}`,
  );
  const families = Object.entries(pricing.families ?? {}).map(
    ([family, rates]) => `WHEN lower(${PRICED_MODEL}) LIKE ${sqlString(`%${family.toLowerCase()}%`)} THEN ${ratesSql(rates)}`,
  );
  return `
    CASE
      ${providers.join('\n      ')}
      WHEN ${EVENTS_ALIAS}.speed = 'fast' AND ${RATES_ALIAS}.fast_input IS NOT NULL THEN ${ratesColumnsSql('fast_')}
      WHEN ${RATES_ALIAS}.model IS NOT NULL THEN ${ratesColumnsSql('')}
      ${families.join('\n      ')}
      ELSE ${ratesSql(pricing.default)}
    END`;
}

export function buildCostExpr(pricing: PricingConfig): string {
  const tokens = (column: string): string => `COALESCE(${EVENTS_ALIAS}.${column}, 0)`;
  const cacheWrite1h = `LEAST(${tokens('cache_write_1h_tokens')}, ${tokens('cache_write_tokens')})`;
  const amounts = [
    tokens('input_tokens'),
    tokens('output_tokens'),
    tokens('cache_read_tokens'),
    `(${tokens('cache_write_tokens')} - ${cacheWrite1h})`,
    cacheWrite1h,
  ];
  // The lambda names the rates, as DuckDB plans a repeated expression again each time, for every file.
  return `
    list_transform([${eventRatesSql(pricing)}], lambda rates:
      (${amounts.map((amount, i) => `${amount} * rates[${i + 1}]`).join(' + ')}) / 1000000.0
    )[1]`;
}
