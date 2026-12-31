import type { InsightEvidence, InsightFinding, SecretKind, SecretPlace } from '@claudescope/shared';
import { SECRET_LABELS, SECRET_PLACE_LABELS } from '@claudescope/shared';
import { queryRows } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { shownFindingsSql, unscannedSessions } from '../secrets/session-secrets.js';
import {
  countByWeek,
  EVIDENCE_CAP,
  isoSql,
  optStr,
  plural,
  scopedCte,
  targetsOf,
  weekSql,
  weeklySeries,
  type Detector,
  type InsightContext,
} from './context.js';

const MAX_SUBJECTS = 15;

// Tokens that expire, URLs that often point to a local database, and an ID that is no secret on its own.
const MEDIUM: ReadonlySet<SecretKind> = new Set(['jwt', 'bearer-token', 'connection-string', 'aws-key-id']);

interface Leak {
  sessionId: string;
  uuid: string | null;
  ts: string | null;
  week: string | null;
  title: string | null;
  kind: SecretKind;
  place: SecretPlace;
  masked: string;
}

async function leaks(ctx: InsightContext): Promise<Leak[]> {
  const rows = await queryRows(
    ctx.conn,
    `${scopedCte(ctx)},
     shown AS (${shownFindingsSql('SELECT id FROM scoped')}),
     -- A copy that a fork made counts only when its original is gone, and then in one file.
     originals AS (
       SELECT * FROM shown c
       WHERE c.forked_from_session_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM shown o
         WHERE o.session_id = c.forked_from_session_id AND o.kind = c.kind AND o.masked = c.masked AND o.place = c.place
           -- A subagent can copy the session it belongs to.
           AND (o.session_id <> c.session_id OR o.forked_from_session_id IS NULL)
       )
       QUALIFY c.forked_from_session_id IS NULL OR c.file_path = first_value(c.file_path) OVER (
         PARTITION BY c.forked_from_session_id, c.kind, c.masked, c.place ORDER BY c.session_id, c.file_path
       )
     ),
     -- Some formats keep the uuid in a copy and do not name the original.
     once AS (
       SELECT * FROM originals c
       QUALIFY row_number() OVER (
         PARTITION BY COALESCE(c.uuid, c.session_id), c.kind, c.masked, c.place
         ORDER BY c.forked_from_session_id IS NOT NULL, c.ts NULLS LAST, c.session_id
       ) = 1
     )
     SELECT o.session_id, o.uuid, ${isoSql('o.ts')} AS ts, ${weekSql(ctx, 'o.ts')} AS week, sc.title,
            o.kind, o.place, o.masked
     FROM once o JOIN scoped sc ON sc.id = o.session_id
     ORDER BY o.ts DESC NULLS LAST, o.session_id, o.uuid, o.kind, o.place, o.masked`,
  );
  return rows.map((r) => {
    const rd = readRow(r, 'insights-secrets');
    return {
      sessionId: rd.str('session_id'),
      uuid: optStr(rd, 'uuid'),
      ts: optStr(rd, 'ts'),
      week: optStr(rd, 'week'),
      title: optStr(rd, 'title'),
      kind: rd.str('kind') as SecretKind,
      place: rd.str('place') as SecretPlace,
      masked: rd.str('masked'),
    };
  });
}

function placesText(list: Leak[]): string {
  const counts = new Map<SecretPlace, number>();
  for (const { place } of list) counts.set(place, (counts.get(place) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([place, n]) => `${n} in ${SECRET_PLACE_LABELS[place]}`)
    .join(', ');
}

function toFinding(ctx: InsightContext, list: Leak[]): InsightFinding {
  const { kind } = list[0]!;
  const sessions = new Set(list.map((l) => l.sessionId)).size;
  const evidence = list.slice(0, EVIDENCE_CAP).map(
    (l): InsightEvidence => ({
      sessionId: l.sessionId,
      ...(l.uuid ? { uuid: l.uuid } : {}),
      ...(l.ts ? { ts: l.ts } : {}),
      ...(l.title ? { title: l.title } : {}),
      detail: `${l.masked} in ${SECRET_PLACE_LABELS[l.place]}`,
    }),
  );
  return {
    detector: 'leaked-secrets',
    severity: MEDIUM.has(kind) ? 'medium' : 'high',
    title: `${SECRET_LABELS[kind]} in ${plural(sessions, 'session')}`,
    detail: `Found ${plural(list.length, 'time')}: ${placesText(list)}. The transcript keeps the value in plain text.`,
    suggestion:
      'If it still works, replace it. To keep the next one out of transcripts, add a deny rule for the file or command it came from.',
    occurrences: list.length,
    sessions,
    weekly: weeklySeries(ctx.weeks, countByWeek(list.flatMap((l) => (l.week ? [l.week] : [])))),
    evidence,
    subjects: [...new Set(list.map((l) => l.masked))].slice(0, MAX_SUBJECTS),
    targets: targetsOf(ctx, ['settings']),
  };
}

export const leakedSecrets: Detector = {
  id: 'leaked-secrets',
  unavailable: () => null,
  run: async (ctx) => {
    const byKind = new Map<SecretKind, Leak[]>();
    for (const leak of await leaks(ctx)) {
      const list = byKind.get(leak.kind);
      if (list) list.push(leak);
      else byKind.set(leak.kind, [leak]);
    }
    return [...byKind.values()].map((list) => toFinding(ctx, list));
  },
  note: async (ctx) => {
    const waiting = await unscannedSessions(ctx.conn, `${scopedCte(ctx)} SELECT id FROM scoped`);
    if (waiting.length === 0) return null;
    return `${plural(waiting.length, 'session')} not scanned yet.`;
  },
};
