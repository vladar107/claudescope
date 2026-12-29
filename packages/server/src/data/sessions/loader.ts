import type { RawEvent } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { connectorById } from '../../connectors/registry.js';

export interface SubagentSource {
  agentId: string;
  agentType: string;
  description: string;
  slug?: string;
  toolUseId?: string;
  parentAgentId?: string;
  prompt?: string;
  workflowId?: string;
  events: RawEvent[];
}

export interface SessionData {
  mainEvents: RawEvent[];
  subagents: SubagentSource[];
  endedAt?: string;
}

export interface LoadSessionOptions {
  resolveImages?: boolean;
  /** Base64 characters to keep. An image beyond it keeps its type and place, with empty data.
   *  Only a connector whose sessions can outgrow the heap has to honour it. */
  imageChars?: number;
  /** Rejects the load once aborted. A connector checks it at least before each file. */
  signal?: AbortSignal;
}

export async function loadSessionData(
  sessionId: string,
  opts?: LoadSessionOptions,
): Promise<SessionData> {
  const conn = await getConnection();
  const rows = await queryRows(
    conn,
    `SELECT path, connector_id FROM files WHERE session_id = ${sqlString(sessionId)} ORDER BY path`,
  );
  const paths = rows.map((r) => String(r.path));
  if (paths.length === 0) return { mainEvents: [], subagents: [] };

  const connectorId = rows[0]?.connector_id != null ? String(rows[0].connector_id) : null;
  return connectorById(connectorId).loadSession(sessionId, paths, opts);
}
