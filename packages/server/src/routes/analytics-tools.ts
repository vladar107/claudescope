import type { FastifyInstance } from 'fastify';
import type { ToolUsageKind, ToolUsageResponse, ToolUsageRow } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { readRow } from '../db/row.js';
import { scopeFilters } from '../data/analytics-scope.js';
import { toolCallRowsSql } from '../data/analytics-metrics.js';
import { DEFAULT_CONNECTOR_ID } from '../data/agent-capabilities.js';
import { collectInstalledSkills, skillNameAliases, skillNameFoldSql } from '../data/skills.js';
import { enumParam } from '../params.js';

const TOOL_USAGE_KINDS = ['tool', 'skill'] as const;

export async function registerToolsRoute(app: FastifyInstance): Promise<void> {
  app.get<{
    Querystring: {
      kind?: string;
      project?: string;
      from?: string;
      to?: string;
      timeZone?: string;
      machine?: string;
    };
  }>('/api/analytics/tools', async (req): Promise<ToolUsageResponse> => {
    const conn = await getConnection();
    const kind: ToolUsageKind = enumParam(req.query.kind, 'kind', TOOL_USAGE_KINDS, 'tool');
    const column = kind === 'skill' ? 'skill_names' : 'tool_names';
    const filters: string[] = [
      "e.type = 'assistant'",
      toolCallRowsSql(),
      `e.${column} <> ''`,
    ];
    filters.push(
      ...(await scopeFilters(conn, req.query, { cwd: 's.project_cwd', ts: 'e.ts', machine: 's.machine_id' })),
    );

    const agent = `COALESCE(u.connector_id, ${sqlString(DEFAULT_CONNECTOR_ID)})`;
    const nameExpr =
      kind === 'skill'
        ? skillNameFoldSql(agent, 'u.raw', skillNameAliases(collectInstalledSkills()))
        : 'u.raw';
    const rows = await queryRows(
      conn,
      `SELECT tool, agent, count(*) AS count
       FROM (
         SELECT ${nameExpr} AS tool, ${agent} AS agent
         FROM (
           SELECT unnest(string_split(e.${column}, ',')) AS raw, s.connector_id
           FROM events e
           JOIN sessions s ON e.session_id = s.id
           WHERE ${filters.join(' AND ')}
         ) u
       ) t
       WHERE tool <> ''
       GROUP BY tool, agent
       ORDER BY count DESC, tool, agent`,
    );
    const result: ToolUsageRow[] = rows.map((r) => {
      const rd = readRow(r, 'analytics-tools');
      return { tool: rd.str('tool'), agent: rd.str('agent'), count: rd.num('count') };
    });
    return { rows: result };
  });
}
