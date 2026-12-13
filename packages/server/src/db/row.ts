export interface RowReader {
  req(col: string): unknown;
  opt(col: string): unknown;
  str(col: string, fallback?: string): string;
  num(col: string, fallback?: number): number;
  bool(col: string): boolean;
}

export function readRow(row: Record<string, unknown>, ctx: string): RowReader {
  const has = (col: string): boolean => Object.prototype.hasOwnProperty.call(row, col);
  const req = (col: string): unknown => {
    if (!has(col)) {
      throw new Error(`${ctx}: expected column '${col}' is missing from the row (SELECT alias drift?)`);
    }
    return row[col];
  };
  return {
    req,
    opt: (col) => (has(col) ? row[col] : undefined),
    str: (col, fallback = '') => {
      const v = req(col);
      return v != null ? String(v) : fallback;
    },
    num: (col, fallback = 0) => {
      const v = req(col);
      if (v == null) return fallback;
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    },
    bool: (col) => Boolean(req(col)),
  };
}
