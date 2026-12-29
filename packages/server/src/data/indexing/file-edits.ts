import type { DuckDBConnection } from '@duckdb/node-api';
import { collectEditCalls, fileStats } from '@claudescope/shared';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { connectorsWithForkStableToolUseIds } from '../agents/capabilities.js';
import { assembleThread, buildSubagentRuns } from '../sessions/parser.js';
import { loadSessionData } from '../sessions/loader.js';

const INSERT_CHUNK = 500;

// PROTOTYPE (CLA-70, PROTO_EDITS=1): edits come from tool calls alone, so a session whose number of
// rows with edit calls did not change since its last extraction keeps its rows.
const EDITS = process.env.PROTO_EDITS === '1';
const extractedAt = new Map<string, number>();

async function editRowCounts(conn: DuckDBConnection, sessionIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < sessionIds.length; i += INSERT_CHUNK) {
    const ids = sessionIds
      .slice(i, i + INSERT_CHUNK)
      .map(sqlString)
      .join(', ');
    const rows = await queryRows(
      conn,
      `SELECT session_id, count(*) AS n FROM events
       WHERE session_id IN (${ids})
         AND (tool_names LIKE '%Edit%' OR tool_names LIKE '%Write%')
       GROUP BY session_id`,
    );
    for (const r of rows) out.set(String(r.session_id), Number(r.n));
  }
  return out;
}

/** Returns the number of sessions whose rows were written again. */
export async function refreshFileEdits(
  conn: DuckDBConnection,
  sessionIds: Iterable<string>,
): Promise<number> {
  const all = [...new Set(sessionIds)].filter((s) => s.length > 0);
  if (all.length === 0) return 0;
  const counts = await editRowCounts(conn, all);
  const affected = EDITS ? all.filter((s) => extractedAt.get(s) !== (counts.get(s) ?? 0)) : all;
  if (affected.length === 0) return 0;

  for (let i = 0; i < affected.length; i += INSERT_CHUNK) {
    const ids = affected
      .slice(i, i + INSERT_CHUNK)
      .map(sqlString)
      .join(', ');
    await conn.run(`DELETE FROM file_edits WHERE session_id IN (${ids})`);
  }

  const toExtract = affected.filter((s) => counts.has(s));
  for (const s of affected) extractedAt.set(s, counts.get(s) ?? 0);
  for (const sessionId of toExtract) {
    try {
      const { mainEvents, subagents } = await loadSessionData(sessionId, { resolveImages: false, imageChars: 0 });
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
      for (let i = 0; i < values.length; i += INSERT_CHUNK) {
        await conn.run(
          `INSERT INTO file_edits VALUES ${values.slice(i, i + INSERT_CHUNK).join(', ')}`,
        );
      }
    } catch (err) {
      extractedAt.delete(sessionId);
      console.warn(`claudescope: skipping file-edit extraction for session ${sessionId}:`, err);
    }
  }
  return affected.length;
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
