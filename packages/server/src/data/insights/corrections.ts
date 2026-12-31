import type { DuckDBConnection } from '@duckdb/node-api';
import type { Correction, CorrectionGroup, CorrectionsResponse } from '@claudescope/shared';
import { redactText, truncateText } from '@claudescope/shared';
import { queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import type { AgentConnector } from '../../connectors/types.js';
import { contractHome } from '../../util/paths.js';
import { INTERRUPT_PREFIX, questionTools } from '../agents/capabilities.js';
import { scopeFilters } from '../analytics/scope.js';
import { connectorFilter, isoSql, optStr, scopedCte } from './context.js';
import { correctionPhrase } from './correction-phrases.js';
import type { InsightsScope } from './index.js';

const MAX_CORRECTIONS = 200;
const TEXT_CHARS = 500;
const SAID_CHARS = 300;
// Redaction runs before the clip: a secret that the clip cuts in half would no longer match.
const READ_CHARS = 20_000;
const OPENING_CHARS = 200;
// Not every question mark: one inside a link asks nothing.
const QUESTION_RE = '\\?($|[\\s"\'”’)\\]*_`])';

interface Match {
  docId: string;
  saidDocId: string | null;
  sessionId: string;
  uuid: string | null;
  ts: string | null;
  title: string | null;
  phrase: string;
  tool: string | null;
  file: string | null;
}

async function findMatches(conn: DuckDBConnection, connector: AgentConnector, cte: string): Promise<Match[]> {
  const injected = [
    `regexp_matches(r.opening, '^<[a-z]')`,
    `starts_with(r.opening, ${sqlString(INTERRUPT_PREFIX)})`,
    ...(connector.injectedTurnSql ? [`COALESCE(${connector.injectedTurnSql('r.opening', 'p.opening')}, false)`] : []),
  ].join(' OR ');
  const asking = questionTools(connector.id);
  // A fork's copies are context for its first own turn, so they are left out only at the end.
  const rows = await queryRows(
    conn,
    `${cte},
     thread AS MATERIALIZED (
       SELECT e.session_id, e.file_path, e.uuid, e.parent_uuid, e.ts, e.type, e.doc_id, e.tool_names, sc.title,
              e.forked_from_session_id IS NOT NULL AS is_copy,
              trim(COALESCE(e.text_content, '')) <> '' AS has_text,
              CASE WHEN e.type = 'user' THEN left(ltrim(e.text_content, E' \\n\\r\\t'), ${OPENING_CHARS}) END AS opening,
              CASE WHEN e.type = 'assistant' THEN right(e.text_content, ${SAID_CHARS}) END AS ending
       FROM events e JOIN scoped sc ON e.session_id = sc.id
       WHERE NOT e.is_sidechain AND NOT e.usage_only AND (e.type = 'assistant' OR trim(e.text_content) <> '')
     ),
     turns AS (SELECT file_path, uuid, parent_uuid, opening FROM thread WHERE type = 'user' AND has_text),
     injected AS (
       SELECT r.file_path, r.uuid
       FROM turns r LEFT JOIN turns p ON p.file_path = r.file_path AND p.uuid = r.parent_uuid
       WHERE ${injected}
     ),
     main AS (
       SELECT t.*, i.uuid IS NOT NULL AS from_harness
       FROM thread t LEFT JOIN injected i ON i.file_path = t.file_path AND i.uuid = t.uuid
     ),
     seen AS (
       SELECT *,
              last_value(CASE
                WHEN type = 'assistant' AND has_text THEN {'doc_id': doc_id, 'ending': ending}
                WHEN type = 'user' AND has_text AND NOT from_harness THEN {'doc_id': NULL, 'ending': ''}
              END IGNORE NULLS) OVER before AS said,
              last_value(CASE WHEN type = 'assistant' THEN tool_names END IGNORE NULLS) OVER before AS last_names,
              last_value(CASE
                WHEN type = 'assistant' AND tool_names <> '' THEN {'uuid': uuid, 'names': tool_names}
                WHEN type = 'user' AND has_text AND NOT from_harness THEN {'uuid': NULL, 'names': ''}
              END IGNORE NULLS) OVER before AS did,
              count(*) FILTER (WHERE type = 'assistant') OVER before AS answers
       FROM main
       WINDOW before AS (PARTITION BY session_id ORDER BY ts, uuid ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
     ),
     edited AS (
       SELECT session_id, uuid, tool_name, any_value(file_path) AS file_path
       FROM file_edits WHERE NOT is_sidechain
       GROUP BY session_id, uuid, tool_name HAVING count(DISTINCT file_path) = 1
     )
     SELECT s.doc_id::VARCHAR AS doc_id, s.said.doc_id::VARCHAR AS said_doc_id, s.session_id, s.uuid,
            ${isoSql('s.ts')} AS ts, s.title, s.opening, s.last_names,
            regexp_matches(COALESCE(s.said.ending, ''), ${sqlString(QUESTION_RE)}) AS asked,
            s.did.names AS tools, f.file_path
     FROM seen s
     LEFT JOIN edited f ON f.session_id = s.session_id AND f.uuid = s.did.uuid
       AND f.tool_name = string_split(s.did.names, ',')[-1]
     WHERE s.type = 'user' AND s.has_text AND NOT s.from_harness AND NOT s.is_copy AND s.answers > 0
     ORDER BY s.ts DESC NULLS LAST, s.session_id, s.uuid`,
  );
  const found = new Map<string, Match>();
  for (const r of rows) {
    const rd = readRow(r, 'insights-corrections');
    const asked = rd.bool('asked') || asking.includes(optStr(rd, 'last_names')?.split(',').at(-1) ?? '');
    const phrase = correctionPhrase(rd.str('opening'), asked);
    if (!phrase) continue;
    const docId = rd.str('doc_id');
    const uuid = optStr(rd, 'uuid');
    const tool = optStr(rd, 'tools')?.split(',').at(-1) || null;
    // Some copies of a resumed session carry no fork mark.
    if (found.has(uuid ?? docId)) continue;
    found.set(uuid ?? docId, {
      docId,
      saidDocId: optStr(rd, 'said_doc_id'),
      sessionId: rd.str('session_id'),
      uuid,
      ts: optStr(rd, 'ts'),
      title: optStr(rd, 'title'),
      phrase,
      tool,
      file: optStr(rd, 'file_path'),
    });
  }
  return [...found.values()];
}

async function readTexts(conn: DuckDBConnection, matches: Match[]): Promise<Map<string, { start: string; end: string }>> {
  const ids = matches.flatMap((m) => (m.saidDocId ? [m.docId, m.saidDocId] : [m.docId]));
  if (ids.length === 0) return new Map();
  const rows = await queryRows(
    conn,
    `SELECT doc_id::VARCHAR AS doc_id, left(text_content, ${READ_CHARS}) AS start_text, right(text_content, ${READ_CHARS}) AS end_text
     FROM events WHERE doc_id IN (${ids.map((id) => `${sqlString(id)}::UBIGINT`).join(', ')})`,
  );
  return new Map(
    rows.map((r) => {
      const rd = readRow(r, 'insights-correction-texts');
      return [rd.str('doc_id'), { start: rd.str('start_text'), end: rd.str('end_text') }];
    }),
  );
}

function ending(text: string): string {
  const clean = redactText(text).trim();
  return clean.length > SAID_CHARS ? `…${clean.slice(-SAID_CHARS).trimStart()}` : clean;
}

function group(corrections: Correction[]): CorrectionGroup[] {
  const groups = new Map<string, Correction[]>();
  for (const c of corrections) {
    const key = c.before.tool ?? '';
    const list = groups.get(key);
    if (list) list.push(c);
    else groups.set(key, [c]);
  }
  return [...groups]
    .map(([tool, list]) => ({
      ...(tool ? { tool } : {}),
      sessions: new Set(list.map((c) => c.sessionId)).size,
      corrections: list,
    }))
    .sort((a, b) => b.corrections.length - a.corrections.length || (a.tool ?? '').localeCompare(b.tool ?? ''));
}

export async function computeCorrections(
  conn: DuckDBConnection,
  connector: AgentConnector,
  scope: InsightsScope,
): Promise<CorrectionsResponse> {
  const sessionFilters = await scopeFilters(conn, scope);
  const where = [connectorFilter(connector.id), ...sessionFilters].join(' AND ');
  const countRows = await queryRows(conn, `SELECT count(*) AS n FROM sessions WHERE ${where}`);
  const matches = await findMatches(conn, connector, scopedCte({ connector, sessionFilters }));
  const listed = matches.slice(0, MAX_CORRECTIONS);
  const texts = await readTexts(conn, listed);
  const corrections = listed.map((m): Correction => {
    const said = m.saidDocId ? ending(texts.get(m.saidDocId)?.end ?? '') : '';
    return {
      sessionId: m.sessionId,
      ...(m.uuid ? { uuid: m.uuid } : {}),
      ...(m.ts ? { ts: m.ts } : {}),
      ...(m.title ? { title: redactText(m.title) } : {}),
      text: truncateText(redactText(texts.get(m.docId)?.start ?? '').trim(), TEXT_CHARS),
      phrase: m.phrase,
      before: { ...(m.tool ? { tool: m.tool } : {}), ...(m.file ? { file: m.file } : {}), ...(said ? { said } : {}) },
    };
  });
  return {
    connectorId: connector.id,
    label: connector.label,
    from: scope.from,
    to: scope.to,
    sessions: readRow(countRows[0] ?? {}, 'insights-count').num('n', 0),
    total: matches.length,
    groups: group(corrections),
    targets: connector
      .harnessConfig()
      .filter((t) => t.kind === 'instructions' || t.kind === 'skills')
      .map((t) => (t.scope === 'global' ? { ...t, path: contractHome(t.path) } : t)),
  };
}
