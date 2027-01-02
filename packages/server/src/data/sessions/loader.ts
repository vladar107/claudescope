import type { RawEvent } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { connectorById } from '../../connectors/registry.js';
import type { AgentConnector } from '../../connectors/types.js';
import { inOriginalOrder, readablePaths } from '../kept/select.js';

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
  /** Events that the run took over from its parent. They are shown, but the run did not make them. */
  copiedUuids?: ReadonlySet<string>;
}

export interface SessionData {
  mainEvents: RawEvent[];
  /** Main events that are copies, when the runs of a session without its main transcript stand in for it. */
  copiedUuids?: ReadonlySet<string>;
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

export async function sessionFiles(
  sessionId: string,
  only: { indexed: boolean } = { indexed: false },
): Promise<{ connector: AgentConnector; paths: string[] }> {
  const id = sqlString(sessionId);
  // After a load that failed halfway, a file can name the session but hold another one. Only the indexer asks
  // for this: a file that is being loaded has no rows for a moment, and the session page must still show it.
  const indexed = only.indexed ? `AND path IN (SELECT file_path FROM events WHERE session_id = ${id})` : '';
  const rows = await queryRows(
    await getConnection(),
    `SELECT path, connector_id FROM files WHERE session_id = ${id} ${indexed} ORDER BY path`,
  );
  const connectorId = rows[0]?.connector_id != null ? String(rows[0].connector_id) : null;
  const connector = connectorById(connectorId);
  return { connector, paths: inOriginalOrder(connector, readablePaths(connector, rows.map((r) => String(r.path)))) };
}

export async function loadSessionData(
  sessionId: string,
  opts?: LoadSessionOptions,
  only?: { indexed: boolean },
): Promise<SessionData> {
  const { connector, paths } = await sessionFiles(sessionId, only);
  if (paths.length === 0) return { mainEvents: [], subagents: [] };
  return connector.loadSession(sessionId, paths, opts);
}
