import type { DuckDBConnection } from '@duckdb/node-api';
import { collectEditCalls, fileStats } from '@claudescope/shared';
import { connectors } from '../../connectors/registry.js';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { connectorsWithForkStableToolUseIds } from '../agents/capabilities.js';
import { assembleThread, buildSubagentRuns } from '../sessions/parser.js';
import { loadSessionData } from '../sessions/loader.js';

const INSERT_CHUNK = 500;

interface EditRows {
  signature: string;
  calls: number;
  /** False when only another session's rows, in a file of this one, hold edit calls. */
  own: boolean;
  /** The same rows always give the same edits. Not so when a file also holds a shadowed copy, which has no rows. */
  fixed: boolean;
}

// What the file edits of a session were extracted from. Unknown after a restart, so extracted once more.
const extractedFrom = new WeakMap<DuckDBConnection, Map<string, string>>();

// Identifies every row with an edit call that the session has, or that is in a file loaded for the session.
async function editRowsOf(conn: DuckDBConnection, sessionIds: string[]): Promise<Map<string, EditRows>> {
  const out = new Map<string, EditRows>();
  const fixed = connectors.filter((c) => c.fixedEditCalls).map((c) => sqlString(c.id)).join(', ');
  for (let i = 0; i < sessionIds.length; i += INSERT_CHUNK) {
    const ids = sessionIds
      .slice(i, i + INSERT_CHUNK)
      .map(sqlString)
      .join(', ');
    const rows = await queryRows(
      conn,
      `
      WITH edit_rows AS (
        SELECT e.session_id, f.session_id AS file_session,
               COALESCE(f.connector_id IN (${fixed || 'NULL'}), FALSE) AS fixed,
               len(regexp_extract_all(e.tool_names, '\\b(Edit|MultiEdit|Write)\\b')) AS calls,
               hash(e.session_id, f.session_id, f.connector_id, e.file_path, e.uuid, e.ts, e.is_sidechain,
                    e.tool_names, e.message_id, e.forked_from_session_id) AS h
        FROM events e JOIN files f ON f.path = e.file_path
        -- By rowid, or DuckDB reads the hashed columns of every row with an edit call in the index.
        WHERE e.rowid IN (
          SELECT rowid FROM events
          WHERE list_has_any(string_split(tool_names, ','), ['Edit', 'MultiEdit', 'Write'])
            AND (session_id IN (${ids}) OR file_path IN (SELECT path FROM files WHERE session_id IN (${ids})))
        )
      )
      SELECT id, count(*) || ':' || sum(h) AS signature, sum(calls) AS calls, bool_or(own) AS own,
             bool_and(fixed) AND id NOT IN (
               SELECT f.session_id FROM files f JOIN shadowed_sessions s ON s.file_path = f.path
               WHERE f.session_id IS NOT NULL
             ) AS fixed
      FROM (
        SELECT session_id AS id, h, calls, fixed, TRUE AS own FROM edit_rows
        UNION ALL
        SELECT file_session, h, calls, fixed, FALSE FROM edit_rows WHERE file_session <> session_id
      )
      WHERE id IN (${ids})
      GROUP BY id
      `,
    );
    for (const r of rows) {
      out.set(String(r.id), {
        signature: String(r.signature),
        calls: Number(r.calls),
        own: Boolean(r.own),
        fixed: Boolean(r.fixed),
      });
    }
  }
  return out;
}

/** Returns whether any session's edits were written again, and the sessions whose edits could not be written. */
export async function refreshFileEdits(
  conn: DuckDBConnection,
  sessionIds: Iterable<string>,
): Promise<{ written: boolean; failed: Set<string> }> {
  const failed = new Set<string>();
  const known = extractedFrom.get(conn) ?? new Map<string, string>();
  extractedFrom.set(conn, known);
  const candidates = [...new Set(sessionIds)].filter((s) => s.length > 0);
  const editRows = await editRowsOf(conn, candidates);
  const signatureOf = (s: string): string => editRows.get(s)?.signature ?? '';
  const affected = candidates.filter((s) => editRows.get(s)?.fixed === false || known.get(s) !== signatureOf(s));
  if (affected.length === 0) return { written: false, failed };

  for (const s of affected) known.delete(s);
  for (let i = 0; i < affected.length; i += INSERT_CHUNK) {
    const ids = affected
      .slice(i, i + INSERT_CHUNK)
      .map(sqlString)
      .join(', ');
    await conn.run(`DELETE FROM file_edits WHERE session_id IN (${ids})`);
  }

  const toExtract = affected.filter((s) => editRows.get(s)?.own);
  for (const s of affected) if (!editRows.get(s)?.own) known.set(s, signatureOf(s));
  for (const sessionId of toExtract) {
    try {
      const { mainEvents, subagents } = await loadSessionData(
        sessionId,
        { resolveImages: false, imageChars: 0 },
        { indexed: true },
      );
      if (mainEvents.length === 0 && subagents.length === 0) continue;
      const thread = assembleThread(mainEvents, { deriveContextSizes: false });
      const runs = buildSubagentRuns(thread, subagents);

      const values: string[] = [];
      for (const call of collectEditCalls(thread, runs)) {
        const { additions, deletions } = fileStats(call.edits);
        values.push(
          `(${sqlString(sessionId)}, ${sqlString(call.uuid)}, ${sqlString(call.toolUseId)},
            try_cast(${sqlString(call.timestamp)} AS TIMESTAMP), ${call.isSidechain},
            ${sqlString(call.toolName)}, ${sqlString(call.path)}, ${additions}, ${deletions}, TRUE)`,
        );
      }
      try {
        for (let i = 0; i < values.length; i += INSERT_CHUNK) {
          await conn.run(
            `INSERT INTO file_edits VALUES ${values.slice(i, i + INSERT_CHUNK).join(', ')}`,
          );
        }
      } catch (err) {
        failed.add(sessionId);
        throw err;
      }
      // Fewer edits than indexed calls can mean that a file could not be read, so the next change tries again.
      const { signature, calls, fixed } = editRows.get(sessionId)!;
      if (fixed && values.length >= calls) known.set(sessionId, signature);
    } catch (err) {
      console.warn(`claudescope: skipping file-edit extraction for session ${sessionId}:`, err);
    }
  }
  return { written: true, failed };
}

// Forks can change tool IDs while preserving the billed message ID and edit order.
// Connectors with fork-stable call ids give copies new uuids, so the call id keys them,
// ranked within the source file in case a provider reuses one; a copy is written after
// its original, so the earliest wins.
export async function electCanonicalEdits(conn: DuckDBConnection): Promise<void> {
  const stableIds = connectorsWithForkStableToolUseIds().map(sqlString).join(', ');
  // A session whose files moved to another one, as after a connector change, leaves its edits behind.
  await conn.run(`DELETE FROM file_edits WHERE session_id NOT IN (SELECT session_id FROM events)`);
  await conn.run(`UPDATE file_edits SET edit_canonical = TRUE`);
  await conn.run(`
    UPDATE file_edits SET edit_canonical = FALSE
    FROM (
      SELECT session_id, uuid, tool_use_id, file_path,
             row_number() OVER (
               PARTITION BY message_id, call_rank, id_rank, call_uuid, call_id, file_path
               ORDER BY forked ASC, ts ASC NULLS LAST, session_id, uuid
             ) AS rn
      FROM (
        SELECT session_id, uuid, tool_use_id, file_path, ts, forked, message_id,
               CASE WHEN message_id IS NOT NULL THEN row_number() OVER (
                 PARTITION BY session_id, message_id, file_path ORDER BY tool_use_id, uuid
               ) END AS call_rank,
               CASE WHEN message_id IS NULL AND stable_ids THEN row_number() OVER (
                 PARTITION BY source_file, tool_use_id, file_path ORDER BY ts, uuid
               ) END AS id_rank,
               CASE WHEN message_id IS NULL AND NOT stable_ids THEN uuid END AS call_uuid,
               CASE WHEN message_id IS NULL THEN tool_use_id END AS call_id
        FROM (
          SELECT fe.session_id, fe.uuid, fe.tool_use_id, fe.file_path, fe.ts,
                 COALESCE(bool_or(e.forked_from_session_id IS NOT NULL), FALSE) AS forked,
                 max(e.message_id) FILTER (
                   WHERE NOT COALESCE(f.connector_id IN (${stableIds || 'NULL'}), FALSE)
                 ) AS message_id,
                 max(e.file_path) AS source_file,
                 COALESCE(bool_or(f.connector_id IN (${stableIds || 'NULL'})), FALSE) AS stable_ids
          FROM file_edits fe
          LEFT JOIN events e ON e.session_id = fe.session_id AND e.uuid = fe.uuid
          LEFT JOIN files f ON f.path = e.file_path
          GROUP BY fe.session_id, fe.uuid, fe.tool_use_id, fe.file_path, fe.ts
        )
      )
    ) w
    WHERE file_edits.session_id = w.session_id
      AND file_edits.uuid = w.uuid
      AND file_edits.tool_use_id = w.tool_use_id
      AND file_edits.file_path = w.file_path
      AND w.rn > 1
  `);
}
