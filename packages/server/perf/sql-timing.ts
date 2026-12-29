import type { DuckDBConnection } from '@duckdb/node-api';
import { getConnection, getLoaderConnection } from '../src/db/duckdb.js';

export interface PhaseTime {
  phase: string;
  ms: number;
  statements: number;
}

const PHASES: [RegExp, string][] = [
  [/\bsearch_/, 'search index update'],
  [/^CHECKPOINT/, 'checkpoint'],
  [/stage\.events AS/, 'file read 1: events'],
  [/stage\.titles AS/, 'file read 2: titles'],
  [/stage\.pr_links AS/, 'file read 3: PR links'],
  [/stage\.compactions AS/, 'file read 4: compactions'],
  [/^INSERT (OR REPLACE )?INTO (events|titles|pr_links|compactions)\b/, 'insert staged rows'],
  [/^DELETE FROM (events|titles|pr_links|compactions|shadowed_sessions)\b/, 'delete old rows of the file'],
  [/^UPDATE events SET usage_canonical|touched_calls/, 'elect usage rows'],
  [/file_edits|edit_rows/, 'file edits'],
  [/\bsessions\b/, 'rebuild sessions'],
];

function phaseOf(sql: string): string {
  const text = sql.trim().replace(/\s+/g, ' ');
  return PHASES.find(([pattern]) => pattern.test(text))?.[1] ?? 'other statements';
}

const patched = new WeakSet<DuckDBConnection>();
let recorded: { phase: string; ms: number }[] = [];

function record(conn: DuckDBConnection): void {
  if (patched.has(conn)) return;
  patched.add(conn);
  const run = conn.run.bind(conn);
  conn.run = (async (sql: string, ...rest: unknown[]) => {
    const start = process.hrtime.bigint();
    try {
      return await (run as (...args: unknown[]) => Promise<unknown>)(sql, ...rest);
    } finally {
      recorded.push({ phase: phaseOf(sql), ms: Number(process.hrtime.bigint() - start) / 1e6 });
    }
  }) as typeof conn.run;
}

/** Times every statement on both connections. Call again after the index was closed and reopened. */
export async function recordStatements(): Promise<void> {
  record(await getConnection());
  record(await getLoaderConnection());
}

export function takeStatementTimes(): PhaseTime[] {
  const byPhase = new Map<string, PhaseTime>();
  for (const { phase, ms } of recorded) {
    const entry = byPhase.get(phase) ?? { phase, ms: 0, statements: 0 };
    entry.ms += ms;
    entry.statements += 1;
    byPhase.set(phase, entry);
  }
  recorded = [];
  return [...byPhase.values()].sort((a, b) => b.ms - a.ms);
}
