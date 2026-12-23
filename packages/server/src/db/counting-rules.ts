export function cacheHitRatio(cacheRead: number, cacheWrite: number, input: number): number {
  const denominator = cacheRead + cacheWrite + input;
  return denominator > 0 ? cacheRead / denominator : 0;
}

export function cacheHitRatioSql(cacheRead: string, cacheWrite: string, input: string): string {
  const read = `COALESCE(${cacheRead}, 0)`;
  const denominator = `(${read} + COALESCE(${cacheWrite}, 0) + COALESCE(${input}, 0))`;
  return `CASE WHEN ${denominator} > 0 THEN ${read}::DOUBLE / ${denominator} ELSE 0 END`;
}

export function usageRowsSql(alias = 'e'): string {
  return `${alias ? `${alias}.` : ''}usage_canonical`;
}

// Split messages repeat usage across rows, but each row can carry a distinct tool call.
export function toolCallRowsSql(alias = 'e'): string {
  return `${alias ? `${alias}.` : ''}forked_from_session_id IS NULL`;
}

// The same costs summed in another row order differ in the last digits, which would swap rows that cost the same.
export function costSumSql(sum: string): string {
  return `round(${sum}, 12)`;
}
