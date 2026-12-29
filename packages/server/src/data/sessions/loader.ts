import type { RawEvent } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { connectorById } from '../../connectors/registry.js';
import type { AgentConnector } from '../../connectors/types.js';

/** What places and names a subagent run. */
export interface SubagentHead {
  agentId: string;
  agentType: string;
  description: string;
  slug?: string;
  toolUseId?: string;
  parentAgentId?: string;
  prompt?: string;
  workflowId?: string;
}

export interface SubagentSource extends SubagentHead {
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

export async function sessionFiles(sessionId: string): Promise<{ connector: AgentConnector; paths: string[] }> {
  const rows = await queryRows(
    await getConnection(),
    `SELECT path, connector_id FROM files WHERE session_id = ${sqlString(sessionId)} ORDER BY path`,
  );
  const connectorId = rows[0]?.connector_id != null ? String(rows[0].connector_id) : null;
  return { connector: connectorById(connectorId), paths: rows.map((r) => String(r.path)) };
}

export async function loadSessionData(
  sessionId: string,
  opts?: LoadSessionOptions,
): Promise<SessionData> {
  const { connector, paths } = await sessionFiles(sessionId);
  if (paths.length === 0) return { mainEvents: [], subagents: [] };
  return connector.loadSession(sessionId, paths, opts);
}
