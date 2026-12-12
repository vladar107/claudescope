/**
 * `repeated-tool-error`: the same failure across several sessions. A failure
 * that recurs across sessions is one the harness keeps walking into, so a
 * rule in the instructions (or a hook that blocks the call) pays for itself.
 *
 * Rows follow THE RULE for per-row counts (fork copies excluded, never the
 * usage election). Interrupts and refused calls are recorded as failed
 * results by some formats but are not failures of the call; the interrupts
 * and denied-calls detectors own them.
 */

import type { InsightEvidence, InsightFinding } from '@claudescope/shared';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { hasToolErrorSignal, INTERRUPT_PREFIX } from '../agent-capabilities.js';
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
import { denialSql } from './denied-calls.js';
import { displayLine, errorLine, errorSignature } from './error-signature.js';

/** A signature is a finding only past both floors: one bad session is not a pattern. */
export const MIN_SESSIONS = 3;
export const MIN_OCCURRENCES = 3;
const MAX_FINDINGS = 10;
/** Most recent failed rows read per harness and window. */
const ROW_CAP = 20_000;

interface Occurrence {
  sessionId: string;
  uuid: string | null;
  ts: string | null;
  week: string | null;
  title: string | null;
  line: string;
}

async function failedRows(ctx: InsightContext): Promise<Occurrence[]> {
  const denial = denialSql(ctx.connector, 'e.tool_error_text');
  const rows = await queryRows(
    ctx.conn,
    `${scopedCte(ctx)}
     SELECT e.session_id, e.uuid, ${isoSql('e.ts')} AS ts, ${weekSql(ctx, 'e.ts')} AS week,
            sc.title, e.tool_error_text
     FROM events e JOIN scoped sc ON e.session_id = sc.id
     WHERE e.tool_error_count > 0 AND ${toolCallRowsSql()}
       AND e.tool_error_text IS NOT NULL
       AND NOT starts_with(ltrim(e.tool_error_text), ${sqlString(INTERRUPT_PREFIX)})
       ${denial ? `AND NOT (${denial})` : ''}
     ORDER BY e.ts DESC NULLS LAST
     LIMIT ${ROW_CAP}`,
  );
  const out: Occurrence[] = [];
  for (const r of rows) {
    const rd = readRow(r, 'insights-tool-errors');
    const line = errorLine(rd.str('tool_error_text'));
    if (!line) continue;
    out.push({
      sessionId: rd.str('session_id'),
      uuid: optStr(rd, 'uuid'),
      ts: optStr(rd, 'ts'),
      week: optStr(rd, 'week'),
      title: optStr(rd, 'title'),
      line,
    });
  }
  return out;
}

/** Group occurrences by signature into findings, most widespread first. */
export function groupFailures(ctx: InsightContext, occurrences: Occurrence[]): InsightFinding[] {
  const groups = new Map<string, Occurrence[]>();
  for (const o of occurrences) {
    const key = errorSignature(o.line);
    const list = groups.get(key);
    if (list) list.push(o);
    else groups.set(key, [o]);
  }

  const findings: InsightFinding[] = [];
  for (const list of groups.values()) {
    const sessions = new Set(list.map((o) => o.sessionId));
    if (sessions.size < MIN_SESSIONS || list.length < MIN_OCCURRENCES) continue;
    const seen = new Set<string>();
    const evidence: InsightEvidence[] = [];
    for (const o of list) {
      if (seen.has(o.sessionId)) continue;
      seen.add(o.sessionId);
      evidence.push({
        sessionId: o.sessionId,
        ...(o.uuid ? { uuid: o.uuid } : {}),
        ...(o.ts ? { ts: o.ts } : {}),
        ...(o.title ? { title: o.title } : {}),
        detail: displayLine(o.line),
      });
      if (evidence.length >= EVIDENCE_CAP) break;
    }
    const line = displayLine(list[0]!.line);
    findings.push({
      detector: 'repeated-tool-error',
      severity: severityOf(sessions.size, 5, 10),
      title: `Fails in ${plural(sessions.size, 'session')}: ${line}`,
      detail: `The same tool failure ${plural(list.length, 'time')} across ${plural(sessions.size, 'session')}, after normalizing paths, ids and numbers.`,
      suggestion:
        'Add a rule to the instructions that avoids the call that fails, or a pre-tool hook that blocks it with the right alternative.',
      occurrences: list.length,
      sessions: sessions.size,
      weekly: weeklySeries(ctx.weeks, countByWeek(list.flatMap((o) => (o.week ? [o.week] : [])))),
      evidence,
      targets: targetsOf(ctx, ['instructions', 'hooks']),
    });
  }
  return findings.sort((a, b) => b.sessions - a.sessions || b.occurrences - a.occurrences).slice(0, MAX_FINDINGS);
}

export const repeatedToolError: Detector = {
  id: 'repeated-tool-error',
  unavailable: (c) => (hasToolErrorSignal(c.id) ? null : `${c.label} transcripts don't mark a tool call as failed.`),
  run: async (ctx) => groupFailures(ctx, await failedRows(ctx)),
};
