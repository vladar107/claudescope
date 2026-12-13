export const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : 0;

export const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
