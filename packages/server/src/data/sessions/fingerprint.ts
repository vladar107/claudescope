import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import type { SessionFingerprintResponse } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { connectorById } from '../../connectors/registry.js';

function defaultStat(path: string): { mtimeMs: number; size: number } {
  const st = statSync(path);
  return { mtimeMs: Math.floor(st.mtimeMs), size: st.size };
}

export interface SessionFileRow {
  path: string;
  connector_id?: unknown;
}

export function fingerprintFromRows(rows: SessionFileRow[]): SessionFingerprintResponse {
  const connector = connectorById(rows[0]?.connector_id != null ? String(rows[0].connector_id) : null);

  const sorted = [...rows].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const parts: string[] = [];
  let lastModifiedMs = 0;
  for (const r of sorted) {
    const path = String(r.path);
    let st: { mtimeMs: number; size: number } | null = null;
    try {
      st = connector.statFile ? connector.statFile(path) : defaultStat(path);
    } catch {}
    if (!st) continue;
    parts.push(`${path}:${st.mtimeMs}:${st.size}`);
    if (st.mtimeMs > lastModifiedMs) lastModifiedMs = st.mtimeMs;
  }

  const fingerprint = createHash('sha1').update(`${rows.length}|${parts.join('|')}`).digest('hex');
  return { fingerprint, lastModifiedMs };
}

export async function computeSessionFingerprint(
  sessionId: string,
): Promise<SessionFingerprintResponse | null> {
  const conn = await getConnection();
  const rows = await queryRows(
    conn,
    `SELECT path, connector_id FROM files WHERE session_id = ${sqlString(sessionId)} ORDER BY path`,
  );
  if (rows.length === 0) return null;
  return fingerprintFromRows(rows as unknown as SessionFileRow[]);
}
