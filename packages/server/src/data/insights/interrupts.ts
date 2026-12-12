/**
 * `interrupts`: what the user keeps stopping. An interrupt during a tool call
 * is grouped by the tool that was running (the last tool the session called
 * before the marker); one while the agent was writing is its own group. A
 * repeated interrupt of the same tool usually means a rule is missing: the
 * agent runs something the user doesn't want, or runs it the wrong way.
 *
 * Main-thread rows only, fork copies excluded, prefix-anchored marker match:
 * the same rules as /api/analytics/errors. A marker that follows a refused
 * call (Claude Code writes one after the user says no) is the refusal's, so
 * it counts under denied-calls instead.
 */

import type { InsightEvidence, InsightFinding } from '@claudescope/shared';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { hasInterruptSignal, INTERRUPT_PREFIX } from '../agent-capabilities.js';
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
import { denialSql } from './denied-calls.js';

const TOOL_USE_MARKER = `${INTERRUPT_PREFIX} for tool use`;
export const MIN_INTERRUPTS = 3;
const MIN_SESSIONS = 2;
const MAX_FINDINGS = 5;
const WHILE_RESPONDING = '';

interface Interrupt {
  sessionId: string;
  uuid: string | null;
  ts: string | null;
  week: string | null;
  title: string | null;
  /** The interrupted tool, or {@link WHILE_RESPONDING}. */
  tool: string;
}

async function interrupts(ctx: InsightContext): Promise<Interrupt[]> {
  const refusal = denialSql(ctx.connector, 'p.tool_error_text');
  const rows = await queryRows(
    ctx.conn,
    `${scopedCte(ctx)},
     ordered AS (
       SELECT e.session_id, e.uuid, e.parent_uuid, e.file_path, e.ts, e.type, e.text_content, sc.title,
              last_value(NULLIF(e.tool_names, '') IGNORE NULLS) OVER (
                PARTITION BY e.session_id ORDER BY e.ts, e.uuid
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
              ) AS prev_tools
       FROM events e JOIN scoped sc ON e.session_id = sc.id
       WHERE NOT e.is_sidechain AND e.forked_from_session_id IS NULL
     )
     SELECT o.session_id, o.uuid, ${isoSql('o.ts')} AS ts, ${weekSql(ctx, 'o.ts')} AS week, o.title,
            starts_with(o.text_content, ${sqlString(TOOL_USE_MARKER)}) AS tool_use, o.prev_tools
     FROM ordered o
     ${refusal ? 'LEFT JOIN events p ON p.file_path = o.file_path AND p.uuid = o.parent_uuid' : ''}
     WHERE o.type = 'user' AND o.text_content LIKE ${sqlString(`${INTERRUPT_PREFIX}%`)}
       ${refusal ? `AND NOT COALESCE(${refusal}, false)` : ''}
     ORDER BY o.ts DESC NULLS LAST`,
  );
  return rows.map((r) => {
    const rd = readRow(r, 'insights-interrupts');
    const prev = optStr(rd, 'prev_tools');
    return {
      sessionId: rd.str('session_id'),
      uuid: optStr(rd, 'uuid'),
      ts: optStr(rd, 'ts'),
      week: optStr(rd, 'week'),
      title: optStr(rd, 'title'),
      tool: rd.bool('tool_use') && prev ? (prev.split(',').at(-1) ?? WHILE_RESPONDING) : WHILE_RESPONDING,
    };
  });
}

function toFindings(ctx: InsightContext, all: Interrupt[]): InsightFinding[] {
  const groups = new Map<string, Interrupt[]>();
  for (const i of all) {
    const list = groups.get(i.tool);
    if (list) list.push(i);
    else groups.set(i.tool, [i]);
  }
  const findings: InsightFinding[] = [];
  for (const [tool, list] of groups) {
    const sessions = new Set(list.map((i) => i.sessionId));
    if (list.length < MIN_INTERRUPTS || sessions.size < MIN_SESSIONS) continue;
    const evidence: InsightEvidence[] = list.slice(0, EVIDENCE_CAP).map((i) => ({
      sessionId: i.sessionId,
      ...(i.uuid ? { uuid: i.uuid } : {}),
      ...(i.ts ? { ts: i.ts } : {}),
      ...(i.title ? { title: i.title } : {}),
    }));
    const what = tool === WHILE_RESPONDING ? 'while the agent was responding' : `during ${tool} calls`;
    findings.push({
      detector: 'interrupts',
      severity: severityOf(list.length, 5, 10),
      title: `Interrupted ${plural(list.length, 'time')} ${what}`,
      detail: `${plural(list.length, 'interrupt')} ${what} across ${plural(sessions.size, 'session')}.`,
      suggestion:
        tool === WHILE_RESPONDING
          ? 'Read what came right before each interrupt; a recurring cause belongs in the instructions as a rule.'
          : `Read the ${tool} calls that were stopped; a recurring one belongs in the instructions as a rule, or in the permission settings as an ask/deny entry.`,
      occurrences: list.length,
      sessions: sessions.size,
      weekly: weeklySeries(ctx.weeks, countByWeek(list.flatMap((i) => (i.week ? [i.week] : [])))),
      evidence,
      targets: targetsOf(ctx, tool === WHILE_RESPONDING ? ['instructions'] : ['instructions', 'settings']),
    });
  }
  return findings.sort((a, b) => b.occurrences - a.occurrences).slice(0, MAX_FINDINGS);
}

export const interruptsDetector: Detector = {
  id: 'interrupts',
  unavailable: (c) => (hasInterruptSignal(c.id) ? null : `${c.label} transcripts don't record a user interrupt.`),
  run: async (ctx) => toFindings(ctx, await interrupts(ctx)),
};
