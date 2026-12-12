/**
 * `denied-calls`: tool calls the user or the harness refused, grouped by who
 * refused (the connector's `refusalKindSql`) and the tool that was refused
 * (the tool calls of the row the refused result answers: its parent, which
 * a subagent running alongside can't stand in for, unlike "the session's
 * previous call"). A call refused again
 * and again is either something the agent should stop trying (an
 * instructions rule) or something the user always allows anyway (an allow
 * rule, so the prompt goes away).
 *
 * Per-row count rules: fork copies excluded, never the usage election. A
 * refusal the user follows with an interrupt counts here only; `interrupts`
 * leaves those markers out.
 */

import type { InsightEvidence, InsightFinding } from '@claudescope/shared';
import { queryRows } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import type { AgentConnector } from '../../connectors/types.js';
import { hasRefusalSignal } from '../agent-capabilities.js';
import { toolCallRowsSql } from '../analytics-metrics.js';
import {
  countByWeek,
  EVIDENCE_CAP,
  isoSql,
  optStr,
  plural,
  scopedCte,
  severityOf,
  targetsOf,
  weekSql,
  weeklySeries,
  type Detector,
  type InsightContext,
} from './context.js';

const MIN_REFUSALS = 3;
const MIN_SESSIONS = 2;
const MAX_FINDINGS = 6;

/**
 * A condition true for a failed result that is really a refusal, for the
 * detectors that must leave refusals out; null when the harness records none.
 */
export function denialSql(connector: AgentConnector, textExpr: string): string | null {
  return connector.refusalKindSql ? `(${connector.refusalKindSql(textExpr)}) IS NOT NULL` : null;
}

interface Refusal {
  sessionId: string;
  uuid: string | null;
  ts: string | null;
  week: string | null;
  title: string | null;
  kind: string;
  tool: string;
}

async function refusals(ctx: InsightContext): Promise<Refusal[]> {
  const kindSql = ctx.connector.refusalKindSql!('e.tool_error_text');
  const rows = await queryRows(
    ctx.conn,
    `${scopedCte(ctx)},
     refused AS (
       SELECT e.session_id, e.uuid, e.parent_uuid, e.file_path, e.ts, sc.title, ${kindSql} AS kind
       FROM events e JOIN scoped sc ON e.session_id = sc.id
       WHERE e.tool_error_count > 0 AND e.tool_error_text IS NOT NULL AND ${toolCallRowsSql()}
     )
     SELECT r.session_id, r.uuid, ${isoSql('r.ts')} AS ts, ${weekSql(ctx, 'r.ts')} AS week, r.title, r.kind,
            p.tool_names AS call_tools
     FROM refused r
     LEFT JOIN events p ON p.file_path = r.file_path AND p.uuid = r.parent_uuid
     WHERE r.kind IS NOT NULL
     ORDER BY r.ts DESC NULLS LAST`,
  );
  return rows.map((r) => {
    const rd = readRow(r, 'insights-refusals');
    return {
      sessionId: rd.str('session_id'),
      uuid: optStr(rd, 'uuid'),
      ts: optStr(rd, 'ts'),
      week: optStr(rd, 'week'),
      title: optStr(rd, 'title'),
      kind: rd.str('kind'),
      tool: optStr(rd, 'call_tools')?.split(',').at(-1) || 'unknown tool',
    };
  });
}

function suggestionFor(kind: string, tool: string): string {
  if (kind === 'user') {
    return `Read what you refused; if you never want it, add an instructions rule (or a deny rule) so ${tool} isn't proposed that way, and if you always allow a variant, add an allow rule.`;
  }
  if (kind === 'permission rule') {
    return `A deny rule keeps blocking ${tool}: add an instructions rule that names the allowed alternative, so the agent stops trying.`;
  }
  return `Read what was blocked; if the agent shouldn't try it, add an instructions rule against it, and if it should be allowed, add an allow rule in the permission settings.`;
}

function toFindings(ctx: InsightContext, all: Refusal[]): InsightFinding[] {
  const groups = new Map<string, Refusal[]>();
  for (const r of all) {
    const key = `${r.kind}\u0000${r.tool}`;
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  const findings: InsightFinding[] = [];
  for (const list of groups.values()) {
    const sessions = new Set(list.map((r) => r.sessionId));
    if (list.length < MIN_REFUSALS || sessions.size < MIN_SESSIONS) continue;
    const { kind, tool } = list[0]!;
    const by = kind === 'user' ? 'You refused' : kind === 'permission' ? 'Permission denied for' : `Refused by ${kind}:`;
    const evidence: InsightEvidence[] = list.slice(0, EVIDENCE_CAP).map((r) => ({
      sessionId: r.sessionId,
      ...(r.uuid ? { uuid: r.uuid } : {}),
      ...(r.ts ? { ts: r.ts } : {}),
      ...(r.title ? { title: r.title } : {}),
    }));
    findings.push({
      detector: 'denied-calls',
      severity: severityOf(list.length, 5, 15),
      title: `${by} ${plural(list.length, `${tool} call`)}`,
      detail: `${plural(list.length, 'refused call')} across ${plural(sessions.size, 'session')}; each one costs a turn and usually a retry.`,
      suggestion: suggestionFor(kind, tool),
      occurrences: list.length,
      sessions: sessions.size,
      weekly: weeklySeries(ctx.weeks, countByWeek(list.flatMap((r) => (r.week ? [r.week] : [])))),
      evidence,
      targets: targetsOf(ctx, ['instructions', 'settings']),
    });
  }
  return findings.sort((a, b) => b.occurrences - a.occurrences).slice(0, MAX_FINDINGS);
}

export const deniedCalls: Detector = {
  id: 'denied-calls',
  unavailable: (c) =>
    hasRefusalSignal(c.id) && c.refusalKindSql ? null : `Claudescope doesn't recognise a refused tool call in ${c.label}'s transcripts.`,
  run: async (ctx) => toFindings(ctx, await refusals(ctx)),
};
