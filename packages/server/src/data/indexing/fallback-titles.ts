import type { DuckDBConnection } from '@duckdb/node-api';
import { connectors } from '../../connectors/registry.js';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { SOURCE_READ_LENGTH, cleanFallbackTitleCandidate } from '../sessions/title.js';

// Raise it when the same message gives another title, and the next pass derives every title again.
const TITLE_REVISION = '2';
const REVISION_KEY = 'title_revision';

// Checked once per open index, so that an idle pass costs no query.
const checked = new WeakSet<DuckDBConnection>();

export async function fallbackTitlesStale(conn: DuckDBConnection): Promise<boolean> {
  if (checked.has(conn)) return false;
  const rows = await queryRows(conn, `SELECT value FROM meta WHERE key = ${sqlString(REVISION_KEY)}`);
  checked.add(conn);
  return rows[0]?.value !== TITLE_REVISION;
}

/** Only once the title of every session is derived. */
export async function markFallbackTitlesCurrent(conn: DuckDBConnection): Promise<void> {
  await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES (${sqlString(REVISION_KEY)}, ${sqlString(TITLE_REVISION)})`);
}

function candidateExpression(): string {
  const branches = connectors
    .filter((c) => c.fallbackTitleCandidateSql)
    .map(
      (c) =>
        `WHEN connector_id = ${sqlString(c.id)} THEN ${c.fallbackTitleCandidateSql!('source', 'text_content')}`,
    );
  if (branches.length === 0) return 'text_content';
  return `CASE ${branches.join(' ')} ELSE text_content END`;
}

export async function applyFallbackTitles(conn: DuckDBConnection, only: string[] | null): Promise<void> {
  const updates: string[] = [];
  const CANDIDATE_BATCH_SIZE = 8;
  const candidateSql = candidateExpression();
  let firstRank = 1;
  let pendingSessionIds = only;

  while (true) {
    const sessionFilter = pendingSessionIds
      ? `AND e.session_id IN (${pendingSessionIds.map(sqlString).join(', ')})`
      : '';
    const lastRank = firstRank + CANDIDATE_BATCH_SIZE - 1;
    const rows = await queryRows(
      conn,
      `
      WITH user_text AS (
        SELECT
          e.session_id,
          e.text_content,
          ltrim(e.text_content) AS source,
          e.ts,
          e.uuid,
          s.connector_id
        FROM events e
        JOIN sessions s ON s.id = e.session_id AND COALESCE(s.title, '') = ''
        WHERE e.role = 'user'
          AND e.text_content IS NOT NULL
          AND length(trim(e.text_content)) > 0
          ${sessionFilter}
      ), candidates AS (
        SELECT
          session_id,
          ts,
          uuid,
          ${candidateSql} AS raw
        FROM user_text
      ), ranked AS (
        SELECT
          session_id,
          left(raw, ${SOURCE_READ_LENGTH}) AS raw,
          row_number() OVER (
            PARTITION BY session_id ORDER BY ts ASC NULLS LAST, uuid
          ) AS candidate_rank
        FROM candidates
        WHERE length(trim(raw)) > 0
      )
      SELECT session_id, raw
      FROM ranked
      WHERE candidate_rank BETWEEN ${firstRank} AND ${lastRank}
      ORDER BY session_id, candidate_rank
      `,
    );
    if (rows.length === 0) break;

    const candidateCounts = new Map<string, number>();
    const resolvedSessionIds = new Set<string>();
    for (const r of rows) {
      const sessionId = String(r.session_id);
      candidateCounts.set(sessionId, (candidateCounts.get(sessionId) ?? 0) + 1);
      if (resolvedSessionIds.has(sessionId)) continue;

      const title = cleanFallbackTitleCandidate(r.raw != null ? String(r.raw) : null);
      if (title.length === 0) continue;
      updates.push(`(${sqlString(sessionId)}, ${sqlString(title)})`);
      resolvedSessionIds.add(sessionId);
    }

    pendingSessionIds = [...candidateCounts]
      .filter(
        ([sessionId, count]) =>
          !resolvedSessionIds.has(sessionId) && count === CANDIDATE_BATCH_SIZE,
      )
      .map(([sessionId]) => sessionId);
    if (pendingSessionIds.length === 0) break;
    firstRank += CANDIDATE_BATCH_SIZE;
  }
  if (updates.length === 0) return;

  const CHUNK = 1000;
  for (let i = 0; i < updates.length; i += CHUNK) {
    await conn.run(`
      UPDATE sessions SET title = v.title, title_derived = TRUE
      FROM (VALUES ${updates.slice(i, i + CHUNK).join(', ')}) AS v(id, title)
      WHERE sessions.id = v.id
    `);
  }
}
