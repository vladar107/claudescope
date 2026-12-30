import type {
  MemorySearchHit,
  SearchResult,
  SearchType,
  SnippetFormat,
} from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { matchedWordsSql, searchScoresSql } from '../../db/search-index.js';
import { readRow, type RowReader, toIso } from '../../db/row.js';
import { projectIdFromCwd } from '../projects/id.js';
import { machineFilter, projectFilter } from '../analytics/scope.js';
import { getKnownMachines } from '../projects/machines.js';
import { DEFAULT_CONNECTOR_ID } from '../agents/capabilities.js';
import { collectMemory } from '../memory/sources.js';
import { makeRankedSnippet, makeSnippet } from './snippet.js';

const MEMORY_LIMIT = 50;

const SESSION_COLUMNS = `s.connector_id AS connector_id,
       s.ended_at AS ended_at,
       s.total_cost_usd AS total_cost_usd,
       s.machine_id AS machine_id`;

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

export async function searchSessions(
  q: string,
  type: SearchType,
  project: string | undefined,
  machine: unknown,
  format: SnippetFormat,
): Promise<SearchResult[]> {
  const conn = await getConnection();
  const identifierQuery = /\d/.test(q);

  const filters: string[] = ['score IS NOT NULL'];
  if (type === 'user' || type === 'assistant') filters.push(`role = ${sqlString(type)}`);
  if (project) filters.push(await projectFilter(conn, project));
  const machineCond = machineFilter(machine);
  if (machineCond) filters.push(machineCond);

  const order = 'exact_match DESC, every_term DESC, round(score, 9) DESC, ts DESC NULLS LAST, session_id, message_uuid, file_path';

  // v0.17 contains the text v0.1 but not its words, so a text needs every term to be an exact match.
  const rows = await queryRows(
    conn,
    `WITH found AS MATERIALIZED (
       SELECT * FROM (
         SELECT
           e.uuid AS message_uuid,
           e.session_id AS session_id,
           e.role AS role,
           e.ts AS ts,
           e.file_path AS file_path,
           e.text_content AS text_content,
           s.project_cwd AS project_cwd,
           s.title AS title,
           ${SESSION_COLUMNS},
           ${
             identifierQuery
               ? `scores.every_term AND contains(lower(e.text_content), ${sqlString(q.toLowerCase())})`
               : 'FALSE'
           } AS exact_match,
           ${identifierQuery ? 'scores.every_term' : 'FALSE'} AS every_term,
           scores.score AS score
         FROM (${searchScoresSql(sqlString(q))}) scores
         JOIN events e ON e.doc_id = scores.doc_id
         JOIN sessions s ON s.id = e.session_id
         WHERE e.text_content IS NOT NULL
       )
       WHERE ${filters.join(' AND ')}
       ORDER BY ${order}
       LIMIT 50
     )
     SELECT *, (${matchedWordsSql(sqlString(q), 'text_content', 'found')}) AS matched_words
     FROM found
     ORDER BY ${order}`,
  );
  const matched = rows[0] ? readRow(rows[0], 'search').str('matched_words') : '';
  const termOfWord = new Map(matched.split(',').map((pair) => pair.split(' ') as [string, string]));

  return rows.map((r): SearchResult => {
    const rd = readRow(r, 'search');
    const cwd = rd.str('project_cwd');
    const text = rd.str('text_content');
    return {
      sessionId: rd.str('session_id'),
      projectId: cwd ? projectIdFromCwd(cwd) : '',
      title: rd.str('title'),
      snippet: makeRankedSnippet(text, termOfWord, format),
      score: rd.num('score'),
      messageUuid: rd.str('message_uuid'),
      role: rd.str('role'),
      ...sessionFields(rd),
    };
  });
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

  const filters: string[] = [
    `(contains(lower(coalesce(e.text_content, '')), ${lit})
      OR contains(lower(coalesce(e.tool_error_text, '')), ${lit})
      OR contains(lower(e.tool_names), ${lit})
      OR contains(lower(e.skill_names), ${lit}))`,
  ];
  if (type === 'user' || type === 'assistant') filters.push(`e.role = ${sqlString(type)}`);
  if (project) filters.push(await projectFilter(conn, project, 's.project_cwd'));
  const machineCond = machineFilter(machine, { machine: 's.machine_id' });
  if (machineCond) filters.push(machineCond);

  const rows = await queryRows(
    conn,
    `SELECT
       e.uuid AS message_uuid,
       e.session_id AS session_id,
       e.role AS role,
       e.text_content AS text_content,
       e.tool_error_text AS tool_error_text,
       e.tool_names AS tool_names,
       e.skill_names AS skill_names,
       s.project_cwd AS project_cwd,
       s.title AS title,
       ${SESSION_COLUMNS},
       CASE
         WHEN contains(lower(coalesce(e.text_content, '')), ${lit}) THEN 'text'
         WHEN contains(lower(coalesce(e.tool_error_text, '')), ${lit}) THEN 'error'
         WHEN contains(lower(e.skill_names), ${lit}) THEN 'skill'
         ELSE 'tool'
       END AS matched
     FROM events e
     JOIN sessions s ON s.id = e.session_id
     WHERE ${filters.join(' AND ')}
     ORDER BY e.ts DESC NULLS LAST, e.session_id, e.uuid, e.file_path
     LIMIT 50`,
  );

  return rows.map((r): SearchResult => {
    const rd = readRow(r, 'search-literal');
    const cwd = rd.str('project_cwd');
    const matched = rd.str('matched');
    const source =
      matched === 'text'
        ? rd.str('text_content')
        : matched === 'error'
          ? rd.str('tool_error_text')
          : matched === 'skill'
            ? `Skills: ${rd.str('skill_names')}`
            : `Tools: ${rd.str('tool_names')}`;
    return {
      sessionId: rd.str('session_id'),
      projectId: cwd ? projectIdFromCwd(cwd) : '',
      title: rd.str('title'),
      snippet: makeSnippet(source, [q], format),
      score: 0,
      messageUuid: rd.str('message_uuid'),
      role: rd.str('role'),
      ...sessionFields(rd),
    };
  });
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
