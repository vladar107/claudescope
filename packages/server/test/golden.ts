import { join } from 'node:path';
import { expect } from 'vitest';
import { sandboxHome } from './golden-fixtures/shared.js';

const GOLDEN_DIR = join(import.meta.dirname, 'golden');

const aliases = new Map<string, string>();

/** Replaces a value that depends on the temporary home, such as a hash of a path. */
export function alias(raw: string, placeholder: string): void {
  aliases.set(raw, placeholder);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function normaliseText(value: string): string {
  let out = value;
  for (const [raw, placeholder] of aliases) out = out.replaceAll(raw, placeholder);
  // Only paths under the home get their separators unified; other backslashes are data.
  const home = new RegExp(`(?:${escapeRe(sandboxHome())}|(?<![^\\s"'(=])~(?=[\\\\/]))([\\\\/][^\\s"'<>|,;]*)?`, 'g');
  return out.replace(home, (match, rest: string | undefined) => {
    const root = match.startsWith('~') ? '~' : '<home>';
    return `${root}${(rest ?? '').replaceAll('\\', '/')}`;
  });
}

export const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function normalise(value: unknown): unknown {
  if (typeof value === 'string') return normaliseText(value);
  if (typeof value === 'bigint') return Number(value);
  // Sums of floats can differ in the last digits with the order DuckDB adds them in.
  if (typeof value === 'number') return Number.isInteger(value) ? value : Number(value.toPrecision(12));
  if (Array.isArray(value)) return value.map(normalise);
  if (value !== null && typeof value === 'object') {
    // Key order is not behaviour, so moving a field must not touch a golden.
    const entries = Object.entries(value).map(([k, v]) => [normaliseText(k), normalise(v)] as const);
    return Object.fromEntries(entries.sort(([a], [b]) => byText(a, b)));
  }
  return value;
}

export async function expectGolden(name: string, value: unknown): Promise<void> {
  await expect(`${JSON.stringify(normalise(value), null, 2)}\n`).toMatchFileSnapshot(join(GOLDEN_DIR, `${name}.json`));
}

export type Row = Record<string, unknown>;

async function describeColumns(sql: string): Promise<{ name: string; type: string }[]> {
  const { getConnection, queryRows } = await import('../src/db/duckdb.js');
  const rows = await queryRows(await getConnection(), `DESCRIBE ${sql}`);
  return rows.map((r) => ({ name: String(r.column_name), type: String(r.column_type) }));
}

export const columnsOf = async (sql: string): Promise<string[]> => (await describeColumns(sql)).map((c) => c.name);

/**
 * Reads rows with every timestamp as text, so no driver value object reaches a golden. Every
 * column ends the sort, so rows it leaves tied are equal.
 */
export async function readTable(sql: string, orderBy: string): Promise<Row[]> {
  const { getConnection, queryRows } = await import('../src/db/duckdb.js');
  const columns = await describeColumns(sql);
  const select = columns.map(({ name, type }) =>
    type === 'TIMESTAMP' ? `strftime("${name}", '%Y-%m-%dT%H:%M:%S.%g') AS "${name}"` : `"${name}"`,
  );
  return queryRows(await getConnection(), `SELECT ${select.join(', ')} FROM (${sql}) t ORDER BY ${[orderBy, ...columns.map((c) => `"${c.name}"`)].join(', ')}`);
}
