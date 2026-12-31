import type { DuckDBConnection } from '@duckdb/node-api';
import type { SecretKind, SecretPlace, SessionMeta, SessionSecret } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { unscannedFiles, SCANNED_FILES_SQL } from './store.js';

/**
 * The findings of the sessions that `sessions` selects, each message once. A record that no message shows
 * counts once per session, and only when no message has the same secret: it often repeats one. Without its last
 * characters, a mask does not tell whether two secrets are the same.
 */
export function shownFindingsSql(sessions: string): string {
  return `
    SELECT * FROM secret_findings f
    WHERE f.session_id IN (${sessions})
      AND (f.place <> 'other' OR NOT EXISTS (
        SELECT 1 FROM secret_findings m
        WHERE m.session_id = f.session_id AND m.kind = f.kind AND m.masked = f.masked AND m.place <> 'other'
          AND regexp_matches(m.masked, '…[^ ]')
      ))
    QUALIFY row_number() OVER (
      PARTITION BY f.session_id, CASE WHEN f.place = 'other' THEN NULL ELSE f.uuid END, f.kind, f.masked, f.place
      ORDER BY f.ts NULLS LAST, f.uuid, f.file_path
    ) = 1`;
}

/** Of the sessions that `sessions` selects, those with a file that waits for a scan. */
export async function unscannedSessions(conn: DuckDBConnection, sessions: string): Promise<string[]> {
  if ((await unscannedFiles(conn)).size === 0) return [];
  const rows = await queryRows(
    conn,
    `SELECT DISTINCT session_id FROM events
     WHERE session_id IN (${sessions}) AND file_path NOT IN (${SCANNED_FILES_SQL})`,
  );
  return rows.map((r) => String(r.session_id));
}

/** Adds what the scan found in each session, and whether it is complete. */
export async function withSecretScans(metas: SessionMeta[]): Promise<SessionMeta[]> {
  if (metas.length === 0) return metas;
  const conn = await getConnection();
  const ids = metas.map((m) => sqlString(m.id)).join(', ');
  const counts = await queryRows(
    conn,
    `SELECT session_id, count(*) AS n FROM (${shownFindingsSql(ids)}) GROUP BY session_id`,
  );
  const found = new Map(counts.map((r) => [String(r.session_id), Number(r.n)]));
  const waiting = new Set(await unscannedSessions(conn, ids));
  return metas.map((meta) => {
    const n = found.get(meta.id) ?? 0;
    const notScanned = waiting.has(meta.id);
    return n > 0 || notScanned ? { ...meta, secrets: { found: n, ...(notScanned ? { notScanned } : {}) } } : meta;
  });
}

export async function secretsOfSession(sessionId: string): Promise<SessionSecret[]> {
  const rows = await queryRows(
    await getConnection(),
    `SELECT kind, masked, place, uuid FROM (${shownFindingsSql(sqlString(sessionId))})
     ORDER BY ts NULLS LAST, uuid, kind, place, masked`,
  );
  return rows.map((r) => {
    const rd = readRow(r, 'session-secrets');
    const uuid = rd.str('uuid');
    return {
      kind: rd.str('kind') as SecretKind,
      masked: rd.str('masked'),
      place: rd.str('place') as SecretPlace,
      ...(uuid ? { uuid } : {}),
    };
  });
}
