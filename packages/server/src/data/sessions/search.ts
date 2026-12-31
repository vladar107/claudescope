import { setImmediate } from 'node:timers/promises';
import type { DuckDBConnection } from '@duckdb/node-api';
import type {
  MemorySearchHit,
  SearchMatch,
  SearchResult,
  SearchType,
  SnippetFormat,
} from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { queryTerms, searchScoresSql, termsOfWords } from '../../db/search-query.js';
import { type Word, wordEdges, wordsLikeTerms } from '../../db/search-words.js';
import { readRow, type RowReader, toIso } from '../../db/row.js';
import { projectIdFromCwd } from '../projects/id.js';
import { machineFilter, projectFilter } from '../analytics/scope.js';
import { getKnownMachines } from '../projects/machines.js';
import { DEFAULT_CONNECTOR_ID } from '../agents/capabilities.js';
import { collectMemory } from '../memory/sources.js';
import { makeRankedSnippet, makeSnippet } from './snippet.js';

const SESSION_LIMIT = 50;
// Each one adds a text to read and to split into words.
const MATCHES_PER_SESSION = 3;
const MEMORY_LIMIT = 50;
const MAX_BLOCK_MS = 10;

type SessionFields = Pick<SearchResult, 'connectorId' | 'endedAt' | 'totalCostUsd' | 'machineId' | 'machineName'>;

function sessionFields(rd: RowReader): SessionFields {
  const fields: SessionFields = {
    connectorId: rd.str('connector_id') || DEFAULT_CONNECTOR_ID,
    endedAt: toIso(rd.req('ended_at')),
    totalCostUsd: rd.num('total_cost_usd'),
  };
  const machineId = rd.str('machine_id');
  if (machineId) {
    fields.machineId = machineId;
    const machineName = getKnownMachines().get(machineId)?.name;
    if (machineName) fields.machineName = machineName;
  }
  return fields;
}

async function searchFilters(
  conn: DuckDBConnection,
  type: SearchType,
  project: string | undefined,
  machine: unknown,
): Promise<string[]> {
  const filters: string[] = [];
  if (type === 'user' || type === 'assistant') filters.push(`e.role = ${sqlString(type)}`);
  if (project) filters.push(await projectFilter(conn, project, 's.project_cwd'));
  const machineCond = machineFilter(machine, { machine: 's.machine_id' });
  if (machineCond) filters.push(machineCond);
  return filters;
}

// The best messages of the best sessions. `matches` has a row of row_id, session_id, ts, doc_id, score, exact_match and
// every_term per message, `share` weighs the scores of a session, and `shown` is the text for the snippet.
// One pass over the matches, and the texts last: a common word matches most messages, and reading their texts takes
// longer than ranking them. The row id finds a message without a scan, and is stable within one statement.
function bestSessionsSql(matches: string, share: string, shown: string): string {
  const rank = `{'exact': exact_match, 'every': every_term, 'score': round(score, 9), 'ts': coalesce(ts, '-infinity'::TIMESTAMP), 'doc': -doc_id::HUGEINT}`;
  return `
     SELECT
       b.score * b.share AS score, b.match_count,
       e.uuid AS message_uuid,
       e.session_id AS session_id,
       e.role AS role,
       ${shown} AS shown,
       s.project_cwd AS project_cwd,
       s.title AS title,
       s.connector_id AS connector_id,
       s.ended_at AS ended_at,
       s.total_cost_usd AS total_cost_usd,
       s.machine_id AS machine_id
     FROM (
       SELECT session_rank, match_count, share, unnest(range(len(top))) AS match_rank, unnest(top, recursive := true)
       FROM (
         SELECT match_count, share, top,
           row_number() OVER (ORDER BY exact_match DESC, round(best * share, 9) DESC, last_ts DESC NULLS LAST, session_id) AS session_rank
         FROM (
           SELECT session_id, count(*) AS match_count, ${share} AS share, bool_or(exact_match) AS exact_match,
             max(score) AS best, max(ts) AS last_ts,
             arg_max({'row_id': row_id, 'score': score}, ${rank}, ${MATCHES_PER_SESSION}) AS top
           FROM (${matches})
           GROUP BY session_id
         )
         ORDER BY session_rank
         LIMIT ${SESSION_LIMIT}
       )
     ) b
     JOIN events e ON e.rowid = b.row_id
     JOIN sessions s ON s.id = e.session_id
     ORDER BY session_rank, match_rank`;
}

function toResults(rows: RowReader[], snippetOf: (rd: RowReader) => string): SearchResult[] {
  const results: SearchResult[] = [];
  for (const rd of rows) {
    const match: SearchMatch = {
      messageUuid: rd.str('message_uuid'),
      role: rd.str('role'),
      snippet: snippetOf(rd),
      score: rd.num('score'),
    };
    const sessionId = rd.str('session_id');
    const last = results.at(-1);
    if (last?.sessionId === sessionId) {
      last.moreMatches.push(match);
      continue;
    }
    const cwd = rd.str('project_cwd');
    results.push({
      sessionId,
      projectId: cwd ? projectIdFromCwd(cwd) : '',
      title: rd.str('title'),
      ...match,
      matchCount: rd.num('match_count'),
      moreMatches: [],
      ...sessionFields(rd),
    });
  }
  return results;
}

// v0.17 contains the text v0.1, but cuts a word. Matching the pattern is slow, so only texts with the phrase get to it.
function holdsPhraseSql(text: string, phrase: string): string {
  const literal = sqlString(phrase);
  const { before, after } = wordEdges(phrase);
  return `CASE WHEN contains(${text}, ${literal})
    THEN regexp_matches(${text}, '${before}' || regexp_escape(${literal}) || '${after}') ELSE FALSE END`;
}

export async function searchSessions(
  q: string,
  type: SearchType,
  project: string | undefined,
  machine: unknown,
  format: SnippetFormat,
): Promise<SearchResult[]> {
  const conn = await getConnection();
  const { terms, termOfWord } = await queryTerms(conn, q);
  if (terms.length === 0) return [];
  const hasDigit = /\d/.test(q);
  const everyTerm = hasDigit ? `bit_count(terms) = ${terms.length}` : 'FALSE';
  // The CASE keeps DuckDB from reading the texts of the other messages.
  const exactMatch = hasDigit
    ? `CASE WHEN ${everyTerm} THEN ${holdsPhraseSql('lower(e.text_content)', q.toLowerCase())} ELSE FALSE END`
    : 'FALSE';
  const filters = await searchFilters(conn, type, project, machine);

  const rows = await queryRows(
    conn,
    bestSessionsSql(
      `SELECT e.rowid AS row_id, e.session_id, e.ts, e.doc_id, scores.score, scores.terms, ${everyTerm} AS every_term,
         ${exactMatch} AS exact_match
       FROM (${searchScoresSql(terms)}) scores
       JOIN events e ON e.doc_id = scores.doc_id
       JOIN sessions s ON s.id = e.session_id
       ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}`,
      `bit_count(bit_or(terms)) / ${terms.length}`,
      'e.text_content',
    ),
  );
  const found = rows.map((r) => readRow(r, 'search'));
  const words = new Map<RowReader, Word[]>();
  let since = performance.now();
  for (const rd of found) {
    words.set(rd, wordsLikeTerms(rd.str('shown'), terms));
    // Other requests wait while long texts are split.
    if (performance.now() - since > MAX_BLOCK_MS) {
      await setImmediate();
      since = performance.now();
    }
  }
  const others = [...words.values()].flat().map((w) => w.word).filter((word) => !termOfWord.has(word));
  for (const [word, term] of await termsOfWords(conn, others)) if (terms.includes(term)) termOfWord.set(word, term);

  return toResults(found, (rd) => makeRankedSnippet(rd.str('shown'), words.get(rd)!, termOfWord, format));
}

export async function searchLiteral(
  q: string,
  type: SearchType,
  project: string | undefined,
  machine: unknown,
  format: SnippetFormat,
): Promise<SearchResult[]> {
  const conn = await getConnection();
  const lit = `lower(${sqlString(q)})`;
  const filters = [
    `(contains(lower(coalesce(e.text_content, '')), ${lit})
      OR contains(lower(coalesce(e.tool_error_text, '')), ${lit})
      OR contains(lower(e.tool_names), ${lit})
      OR contains(lower(e.skill_names), ${lit}))`,
    ...(await searchFilters(conn, type, project, machine)),
  ];

  const matched = `CASE
      WHEN contains(lower(coalesce(e.text_content, '')), ${lit}) THEN e.text_content
      WHEN contains(lower(coalesce(e.tool_error_text, '')), ${lit}) THEN e.tool_error_text
      WHEN contains(lower(e.skill_names), ${lit}) THEN 'Skills: ' || e.skill_names
      ELSE 'Tools: ' || e.tool_names
    END`;

  const rows = await queryRows(
    conn,
    bestSessionsSql(
      `SELECT e.rowid AS row_id, e.session_id, e.ts, e.doc_id, 0 AS score, TRUE AS every_term, TRUE AS exact_match
       FROM events e
       JOIN sessions s ON s.id = e.session_id
       WHERE ${filters.join(' AND ')}`,
      '1',
      matched,
    ),
  );

  return toResults(rows.map((r) => readRow(r, 'search-literal')), (rd) => makeSnippet(rd.str('shown'), [q], format));
}

export async function searchMemory(
  terms: string[],
  project: string | undefined,
  format: SnippetFormat,
): Promise<MemorySearchHit[]> {
  const lowered = terms.map((t) => t.toLowerCase());
  const items = await collectMemory();
  const scored: { hits: number; hit: MemorySearchHit }[] = [];

  for (const it of items) {
    if (project && (it.scope !== 'project' || it.projectId !== project)) continue;

    const s = it.source;
    const haystack = `${s.title}\n${s.description ?? ''}\n${s.category ?? ''}\n${s.markdown}`.toLowerCase();
    const hits = lowered.filter((t) => t && haystack.includes(t)).length;
    if (hits === 0) continue;

    const bodyHasTerm = lowered.some((t) => t && s.markdown.toLowerCase().includes(t));
    const snippet = makeSnippet(bodyHasTerm ? s.markdown : s.title, terms, format);

    scored.push({
      hits,
      hit: {
        connectorId: it.connectorId,
        label: it.label,
        scope: it.scope,
        ...(it.projectId ? { projectId: it.projectId } : {}),
        ...(it.projectDisplayName ? { projectDisplayName: it.projectDisplayName } : {}),
        title: s.title,
        ...(s.category ? { category: s.category } : {}),
        snippet,
        sourcePath: s.sourcePath,
        ...(s.originSessionId ? { originSessionId: s.originSessionId } : {}),
      },
    });
  }

  return scored
    .sort((a, b) => b.hits - a.hits)
    .slice(0, MEMORY_LIMIT)
    .map((x) => x.hit);
}
