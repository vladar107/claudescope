import type { DuckDBConnection } from '@duckdb/node-api';
import { KEPT_DIR } from '../../config.js';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { sep } from 'node:path';

// Held in memory: a column for it would make every index read all transcripts again.
let kept: ReadonlySet<string> = new Set();
let readFrom: DuckDBConnection | null = null;

const IS_KEPT_FILE = `starts_with(file_path, ${sqlString(KEPT_DIR + sep)})`;

export const isKeptSession = (id: string): boolean => kept.has(id);

export const keptSessionCount = (): number => kept.size;

/** Call it after the rows of kept files have changed. Without a change, only the first call for an index reads it. */
export async function refreshKeptSessions(conn: DuckDBConnection, changed: boolean): Promise<void> {
  if (!changed && readFrom === conn) return;
  const [any] = await queryRows(conn, `SELECT 1 FROM files WHERE starts_with(path, ${sqlString(KEPT_DIR + sep)}) LIMIT 1`);
  const rows = any
    ? await queryRows(conn, `SELECT session_id FROM events GROUP BY session_id HAVING bool_and(${IS_KEPT_FILE})`)
    : [];
  kept = new Set(rows.map((r) => String(r.session_id)));
  readFrom = conn;
}

export async function seedKeptSessions(): Promise<void> {
  await refreshKeptSessions(await getConnection(), false);
}

/** Other sessions in the kept files of this one, which are deleted with it. */
export async function sessionsKeptWith(id: string): Promise<string[]> {
  const rows = await queryRows(
    await getConnection(),
    `SELECT DISTINCT session_id FROM events
     WHERE session_id <> ${sqlString(id)}
       AND file_path IN (SELECT file_path FROM events WHERE session_id = ${sqlString(id)} AND ${IS_KEPT_FILE})`,
  );
  return rows.map((r) => String(r.session_id));
}
