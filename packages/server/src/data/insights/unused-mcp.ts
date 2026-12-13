/**
 * `unused-mcp`: configured MCP servers the harness never called in the window.
 * Every enabled server's tool schemas load into each session's context, so an
 * unused one is a fixed cost and widens the model's choice of tools for
 * nothing.
 *
 * Calls are counted per raw tool name (THE RULE for per-row counts), from
 * `tool_names` plus the MCP calls wrapper calls made (`nested_tool_names`),
 * and attributed to a server by the connector's `mcpToolPrefix`, longest
 * prefix first; servers sharing that prefix are all credited. Disabled servers are skipped, and so is a project server whose
 * project had no session in scope: neither loaded anywhere.
 */

import type { InsightFinding } from '@claudescope/shared';
import { queryRows } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import type { McpServerEntry } from '../../connectors/types.js';
import { contractHome } from '../../util/paths.js';
import { hasMcpInvocationSignal } from '../agent-capabilities.js';
import { toolCallRowsSql } from '../analytics-metrics.js';
import { MIN_SESSIONS_FOR_UNUSED } from './unused-extensions.js';
import { plural, scopedCte, targetsOf, weeklySeries, type Detector, type InsightContext } from './context.js';

async function toolCalls(ctx: InsightContext): Promise<Map<string, number>> {
  const rows = await queryRows(
    ctx.conn,
    `${scopedCte(ctx)}
     SELECT t.tool, count(*) AS calls
     FROM (
       SELECT unnest(list_concat(string_split(e.tool_names, ','), string_split(e.nested_tool_names, ','))) AS tool
       FROM events e JOIN scoped sc ON e.session_id = sc.id
       WHERE e.type = 'assistant' AND ${toolCallRowsSql()} AND (e.tool_names <> '' OR e.nested_tool_names <> '')
     ) t
     WHERE t.tool <> ''
     GROUP BY t.tool`,
  );
  return new Map(rows.map((r) => {
    const rd = readRow(r, 'insights-mcp');
    return [rd.str('tool'), rd.num('calls')] as const;
  }));
}

/**
 * Calls per server, each tool name credited to the server with the longest
 * matching prefix. Servers whose prefixes are identical (a user server and a
 * plugin's of the same name, where the format doesn't tell them apart) are all
 * credited: the call can't be attributed to one, and none may read as unused.
 */
export function callsPerServer(
  servers: McpServerEntry[],
  prefixOf: (s: McpServerEntry) => string,
  calls: Map<string, number>,
): Map<McpServerEntry, number> {
  const byPrefix = servers
    .map((s) => ({ s, prefix: prefixOf(s) }))
    .sort((a, b) => b.prefix.length - a.prefix.length);
  const out = new Map<McpServerEntry, number>(servers.map((s) => [s, 0]));
  for (const [tool, n] of calls) {
    const hit = byPrefix.find((p) => tool.startsWith(p.prefix));
    if (!hit) continue;
    for (const p of byPrefix) if (p.prefix === hit.prefix) out.set(p.s, (out.get(p.s) ?? 0) + n);
  }
  return out;
}

/** The project dirs of the sessions in scope, home contracted like `McpServerEntry.project`. */
async function scopedProjects(ctx: InsightContext): Promise<Set<string>> {
  const rows = await queryRows(ctx.conn, `${scopedCte(ctx, ['project_cwd'])} SELECT DISTINCT project_cwd FROM scoped WHERE project_cwd IS NOT NULL`);
  return new Set(rows.map((r) => contractHome(readRow(r, 'insights-mcp-projects').str('project_cwd'))));
}

function subjectOf(s: McpServerEntry): string {
  const where = s.plugin ? `plugin ${s.plugin.name}` : s.scope === 'project' && s.project ? s.project : null;
  return where ? `${s.name} (${where})` : s.name;
}

export const unusedMcp: Detector = {
  id: 'unused-mcp',
  unavailable: (c) =>
    !c.mcpServers
      ? `Claudescope doesn't read ${c.label}'s MCP configuration.`
      : hasMcpInvocationSignal(c.id) && c.mcpToolPrefix
        ? null
        : `Claudescope doesn't attribute ${c.label}'s tool calls to an MCP server.`,
  run: async (ctx): Promise<InsightFinding[]> => {
    const { connector } = ctx;
    let servers: McpServerEntry[];
    try {
      servers = (connector.mcpServers?.() ?? []).filter((s) => s.enabled !== false);
    } catch (err) {
      console.warn(`[insights] ${connector.id} mcpServers failed:`, err);
      return [];
    }
    if (servers.length === 0 || !connector.mcpToolPrefix || ctx.sessionCount < MIN_SESSIONS_FOR_UNUSED) return [];
    const projects = await scopedProjects(ctx);
    servers = servers.filter((s) => s.scope !== 'project' || (s.project !== undefined && projects.has(s.project)));
    if (servers.length === 0) return [];
    const perServer = callsPerServer(servers, connector.mcpToolPrefix.bind(connector), await toolCalls(ctx));
    const unused = servers.filter((s) => (perServer.get(s) ?? 0) === 0).sort((a, b) => a.name.localeCompare(b.name));
    if (unused.length === 0) return [];
    return [
      {
        detector: 'unused-mcp',
        severity: unused.length >= 3 ? 'medium' : 'low',
        title: `${plural(unused.length, 'MCP server')} of ${servers.length} never called in the window`,
        detail: `Enabled, but no tool of theirs was called in ${plural(ctx.sessionCount, 'session')}; every session they are enabled for still carries them in its context.`,
        suggestion: 'Disable or remove the servers you no longer use, or scope them to the projects that need them.',
        occurrences: unused.length,
        sessions: 0,
        weekly: weeklySeries(ctx.weeks, new Map()),
        evidence: [],
        subjects: unused.map(subjectOf),
        targets: targetsOf(ctx, ['mcp']),
      },
    ];
  },
};
