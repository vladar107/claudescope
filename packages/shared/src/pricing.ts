export interface ModelRates {
  input: number;
  output: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  cacheRead: number;
  contextWindow?: number;
  fast?: FastRates;
}

export interface FastRates {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  cacheWrite1h?: number;
}

export interface FetchedPricing {
  fetchedAt: string;
  models: Record<string, ModelRates>;
}

export interface PricingConfig {
  schemaVersion?: number;
  models: Record<string, ModelRates>;
  families?: Record<string, ModelRates>;
  providers?: Record<string, ModelRates>;
  default: ModelRates;
}

export function isZeroRated(r: ModelRates): boolean {
  return r.input === 0 && r.output === 0 && r.cacheWrite === 0 && r.cacheRead === 0;
}
