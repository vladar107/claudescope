import { isAbsolute, resolve } from 'node:path';
import type {
  AnalyticsResponse,
  SearchResponse,
  SessionDetailResponse,
  SessionMeta,
  ToolUsageKind,
  ToolUsageResponse,
} from '@claudescope/shared';
import { orderSubagentRunsDepthFirst, redactText, threadItemsToMarkdown } from '@claudescope/shared';
import { projectCwdFromCwd, projectIdFromCwd } from '../data/projects/id.js';

export const DEFAULT_LIMIT = 20;
export const DEFAULT_MAX_TOOL_CHARS = 2000;
export const DEFAULT_TURNS = 20;

export const fmtCost = (usd: number): string => `$${usd.toFixed(2)}`;
export const fmtTokens = (n: number): string => n.toLocaleString('en-US');
export const day = (iso: string): string => iso.slice(0, 10);

export function table(headers: string[], rows: string[][], right: boolean[] = []): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]): string =>
    cells
      .map((c, i) => (right[i] ? c.padStart(widths[i] ?? 0) : c.padEnd(widths[i] ?? 0)))
      .join('  ')
      .trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

export interface WindowArgs {
  offset?: number;
  limit?: number;
  around?: string;
  radius?: number;
  tail?: number;
}

export function resolveWindowArgs(args: WindowArgs): WindowArgs {
  if (args.tail !== undefined) return { tail: args.tail };
  const unwindowed =
    args.around === undefined && args.offset === undefined && args.limit === undefined;
  return unwindowed
    ? { offset: 0, limit: DEFAULT_TURNS }
    : { offset: args.offset, limit: args.limit, around: args.around, radius: args.radius };
}

export function projectIdForCwd(cwd: string): string {
  const absolute = isAbsolute(cwd) ? cwd : resolve(cwd);
  return projectIdFromCwd(projectCwdFromCwd(absolute.replace(/(?<=.)[/\\]+$/, '')));
}

export function analyticsTotalsLine(totals: AnalyticsResponse['totals']): string {
  return (
    `Total: ${fmtTokens(totals.totalTokens)} tok · ${fmtCost(totals.costUsd)} · ` +
    `${totals.messageCount} responses · cache hit ${(totals.cacheHitRatio * 100).toFixed(0)}%`
  );
}

export function shapeSearchResults(res: SearchResponse, limit: number): string {
  const sessions = res.sessions.slice(0, limit);
  const memory = res.memory.slice(0, limit);
  if (sessions.length === 0 && memory.length === 0) return 'No matches.';

  const parts: string[] = [];
  if (sessions.length > 0) {
    parts.push(
      `${sessions.length} session(s), each with its best match:`,
      ...sessions.map(
        (h) =>
          `- [${h.role}] ${h.title} (session ${h.sessionId}, project ${h.projectId}, uuid ${h.messageUuid})${h.matchCount > 1 ? ` · ${h.matchCount} matches` : ''}\n` +
          `  "${h.snippet}"`,
      ),
    );
  }
  if (memory.length > 0) {
    parts.push(
      `${memory.length} memory hit(s):`,
      ...memory.map(
        (h) =>
          `- ${h.title}${h.category ? ` (${h.category})` : ''} [${h.connectorId}] — ${h.sourcePath}\n` +
          `  "${h.snippet}"`,
      ),
    );
  }
  return parts.join('\n');
}

function contextSuffix(meta: SessionMeta): string {
  const parts: string[] = [];
  if (meta.contextTokens !== undefined) {
    const pct = meta.contextWindow ? ` (${Math.round((meta.contextTokens / meta.contextWindow) * 100)}%)` : '';
    parts.push(`ctx ${fmtTokens(meta.contextTokens)}${pct}`);
  }
  if (meta.compactionCount !== undefined) {
    parts.push(`${meta.compactionCount} compaction${meta.compactionCount === 1 ? '' : 's'}`);
  }
  return parts.map((p) => ` · ${p}`).join('');
}

export function shapeSessionMarkdown(data: SessionDetailResponse, redact: boolean): string {
  const { meta, window } = data;
  const r = redact ? redactText : (s: string) => s;
  const head = [
    `# ${r(meta.title)}`,
    `session ${meta.id} [${meta.connectorId}] · project ${meta.projectDisplayName} · ` +
      `${meta.startedAt} → ${meta.endedAt} · ${fmtTokens(meta.totalTokens)} tok · ${fmtCost(meta.totalCostUsd)}` +
      contextSuffix(meta),
  ];
  if (window) {
    const end = window.offset + window.limit;
    head.push(
      `Turns ${window.offset + 1}–${end} of ${window.total}` +
        (window.anchorFound === false ? ' (around uuid not found — showing the start)' : '') +
        (end < window.total ? ` — page on with {offset: ${end}}` : ''),
    );
  }

  const opts = { redact };
  const parts = [head.join('\n'), '---', threadItemsToMarkdown(data.thread, opts)];
  const byId = new Map(data.subagents.map((run) => [run.agentId, run]));
  for (const run of orderSubagentRunsDepthFirst(data.subagents)) {
    const parent = run.parentAgentId ? byId.get(run.parentAgentId) : undefined;
    const nested = parent ? ` · nested in ${r(parent.description || parent.agentId)}` : '';
    parts.push(
      `--- subagent · ${run.agentType} — ${r(run.description || run.agentId)}${nested} ---`,
      threadItemsToMarkdown(run.thread, opts),
    );
  }
  return parts.join('\n\n');
}

export function shapeToolUsage(res: ToolUsageResponse, kind: ToolUsageKind): string {
  if (res.rows.length === 0) {
    return kind === 'skill' ? 'No skill calls in range.' : 'No tool calls in range.';
  }
  return table(
    ['KEY', 'AGENT', 'COUNT'],
    res.rows.map((r) => [r.tool, r.agent, String(r.count)]),
    [false, false, true],
  );
}
