import type { FastifyInstance } from 'fastify';
import type {
  AnalyticsGroupBy,
  AnalyticsResponse,
  AnalyticsRow,
  AnalyticsTotals,
} from '@claudescope/shared';
import { getConnection, queryRows } from '../db/duckdb.js';
import { readRow } from '../db/row.js';
import { cacheHitRatio } from '../data/analytics-metrics.js';
import {
  analyticsTimeZone,
  localTimestampSql,
  scopeFilters,
} from '../data/analytics-scope.js';
import { projectIdFromCwd } from '../data/project-id.js';
import { enumParam } from '../params.js';

const ANALYTICS_GROUPS = ['project', 'model', 'day', 'agent'] as const;

const WITH_SESSIONS = 'FROM events e JOIN sessions s ON e.session_id = s.id';

function groupSource(
  groupBy: AnalyticsGroupBy,
  timeZone: string,
  withSessions: boolean,
): { keyExpr: string; fromSql: string } {
  const eventsOnly = withSessions ? WITH_SESSIONS : 'FROM events e';
  switch (groupBy) {
    case 'model':
      return { keyExpr: "COALESCE(e.model, 'unknown')", fromSql: eventsOnly };
    case 'day':
      return {
        keyExpr: `strftime(${localTimestampSql('e.ts', timeZone)}, '%Y-%m-%d')`,
        fromSql: eventsOnly,
      };
    case 'agent':
      return { keyExpr: "COALESCE(s.connector_id, 'unknown')", fromSql: WITH_SESSIONS };
    case 'project':
    default:
      return { keyExpr: "COALESCE(s.project_cwd, 'unknown')", fromSql: WITH_SESSIONS };
  }
}

export async function registerAnalyticsRoute(app: FastifyInstance): Promise<void> {
  app.get<{
    Querystring: {
      groupBy?: string;
      project?: string;
      from?: string;
      to?: string;
      timeZone?: string;
      machine?: string;
    };
  }>('/api/analytics', async (req): Promise<AnalyticsResponse> => {
    const conn = await getConnection();
    const groupBy = enumParam(req.query.groupBy, 'groupBy', ANALYTICS_GROUPS, 'project');
    const timeZone = await analyticsTimeZone(conn, req.query.timeZone);
    const project = req.query.project || undefined;
    const { keyExpr, fromSql } = groupSource(groupBy, timeZone, project !== undefined);

    const filters: string[] = [
      "e.type = 'assistant'",
      ...(await scopeFilters(
        conn,
        { project, from: req.query.from, to: req.query.to, timeZone, machine: req.query.machine },
        { cwd: 's.project_cwd', ts: 'e.ts', sessionId: 'e.session_id' },
      )),
    ];
    const whereSql = `WHERE ${filters.join(' AND ')}`;

    const rows = await queryRows(
      conn,
      `SELECT
         ${keyExpr} AS group_key,
         sum(e.input_tokens) FILTER (WHERE e.usage_canonical) AS input_tokens,
         sum(e.output_tokens) FILTER (WHERE e.usage_canonical) AS output_tokens,
         sum(e.cache_write_tokens) FILTER (WHERE e.usage_canonical) AS cache_write_tokens,
         sum(e.cache_read_tokens) FILTER (WHERE e.usage_canonical) AS cache_read_tokens,
         sum(e.cost_usd) FILTER (WHERE e.usage_canonical) AS cost_usd,
         count(*) FILTER (WHERE e.usage_canonical) AS message_count
       ${fromSql}
       ${whereSql}
       GROUP BY group_key
       ORDER BY cost_usd DESC`,
    );

    const resultRows: AnalyticsRow[] = rows.map((r) => {
      const rd = readRow(r, 'analytics');
      const input = rd.num('input_tokens');
      const output = rd.num('output_tokens');
      const cacheWrite = rd.num('cache_write_tokens');
      const cacheRead = rd.num('cache_read_tokens');
      let key = rd.str('group_key');
      if (groupBy === 'project' && key && key !== 'unknown') {
        key = projectIdFromCwd(key);
      }
      return {
        key,
        inputTokens: input,
        outputTokens: output,
        cacheCreationTokens: cacheWrite,
        cacheReadTokens: cacheRead,
        totalTokens: input + output + cacheWrite + cacheRead,
        costUsd: rd.num('cost_usd'),
        cacheHitRatio: cacheHitRatio(cacheRead, cacheWrite, input),
        messageCount: rd.num('message_count'),
      };
    });

    const totals: AnalyticsTotals = resultRows.reduce<AnalyticsTotals>(
      (acc, row) => {
        acc.inputTokens += row.inputTokens;
        acc.outputTokens += row.outputTokens;
        acc.cacheCreationTokens += row.cacheCreationTokens;
        acc.cacheReadTokens += row.cacheReadTokens;
        acc.totalTokens += row.totalTokens;
        acc.costUsd += row.costUsd;
        acc.messageCount += row.messageCount;
        return acc;
      },
      {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        cacheHitRatio: 0,
        messageCount: 0,
      },
    );
    totals.cacheHitRatio = cacheHitRatio(
      totals.cacheReadTokens,
      totals.cacheCreationTokens,
      totals.inputTokens,
    );

    return { rows: resultRows, totals };
  });
}
