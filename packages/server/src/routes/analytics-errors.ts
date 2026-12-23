import type { FastifyInstance } from 'fastify';
import type { DuckDBConnection } from '@duckdb/node-api';
import type { ErrorAnalyticsResponse, ErrorAnalyticsRow, AnalyticsScopeQuery } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { readRow } from '../db/row.js';
import { scopeFilters } from '../data/analytics-scope.js';
import { toolCallRowsSql } from '../data/analytics-metrics.js';
import { errorAvailabilityNote, hasInterruptSignal, INTERRUPT_PREFIX } from '../data/agent-capabilities.js';
import type { RawQuery } from '../params.js';

export interface ErrorScope {
  project?: string;
  from?: string;
  to?: string;
  timeZone?: string;
  machine?: string;
}

export interface ErrorSignals {
  connectorId: string;
  sessions: number;
  toolCalls: number;
  toolErrors: number | null;
  interrupts: number;
}

export async function errorSignalsByAgent(
  conn: DuckDBConnection,
  scope: ErrorScope,
): Promise<ErrorSignals[]> {
  const filters = await scopeFilters(conn, scope);
  const whereSql = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';

  const rows = await queryRows(
    conn,
    `WITH scoped AS (SELECT id, connector_id FROM sessions ${whereSql})
     SELECT
       COALESCE(sc.connector_id, 'unknown') AS connector_id,
       count(DISTINCT sc.id) AS sessions,
       COALESCE(sum(e.tool_use_count) FILTER (WHERE e.type = 'assistant' AND ${toolCallRowsSql()}), 0) AS tool_calls,
       -- Errors live wherever the connector recorded the tool_result (user rows
       -- for Claude Code/Codex), so no type filter — only the fork exclusion. If
       -- the original file is later deleted the surviving copy goes uncounted —
       -- an accepted edge, same as the interrupt count.
       sum(e.tool_error_count) FILTER (WHERE ${toolCallRowsSql()}) AS tool_errors,
       count(*) FILTER (
         WHERE e.type = 'user' AND NOT e.is_sidechain AND e.forked_from_session_id IS NULL
           AND e.text_content LIKE ${sqlString(`${INTERRUPT_PREFIX}%`)}
       ) AS interrupts
     FROM scoped sc
     LEFT JOIN events e ON e.session_id = sc.id
     GROUP BY COALESCE(sc.connector_id, 'unknown')
     ORDER BY sessions DESC, connector_id`,
  );

  return rows.map((r) => {
    const rd = readRow(r, 'analytics-errors');
    const rawErrors = rd.opt('tool_errors');
    return {
      connectorId: rd.str('connector_id', 'unknown'),
      sessions: rd.num('sessions'),
      toolCalls: rd.num('tool_calls'),
      toolErrors: rawErrors == null ? null : Number(rawErrors),
      interrupts: rd.num('interrupts'),
    };
  });
}

export async function registerErrorsRoute(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: RawQuery<AnalyticsScopeQuery> }>('/api/analytics/errors', async (req): Promise<ErrorAnalyticsResponse> => {
    const conn = await getConnection();
    const signals = await errorSignalsByAgent(conn, req.query);

    const rows: ErrorAnalyticsRow[] = signals.map((s) => {
      const interrupted = hasInterruptSignal(s.connectorId);
      const note = errorAvailabilityNote(s.connectorId);
      return {
        connectorId: s.connectorId,
        sessions: s.sessions,
        toolCalls: s.toolCalls,
        toolErrors: s.toolErrors,
        errorRate: s.toolErrors === null || s.toolCalls === 0 ? null : s.toolErrors / s.toolCalls,
        interrupts: interrupted ? s.interrupts : null,
        interruptsPerSession: interrupted && s.sessions > 0 ? s.interrupts / s.sessions : null,
        ...(note ? { availabilityNote: note } : {}),
      };
    });

    return { rows };
  });
}
