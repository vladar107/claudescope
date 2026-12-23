import type { SkillUsage } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { DEFAULT_CONNECTOR_ID } from '../agents/capabilities.js';
import { toolCallRowsSql } from '../../db/counting-rules.js';

// agent -> project cwd ('' when a session has none) -> skill or subagent name -> usage
export type ProjectUsageIndex = Map<string, Map<string, Map<string, SkillUsage>>>;

export function getOrSet<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = make();
    map.set(key, value);
  }
  return value;
}

export async function loadProjectUsage(
  column: 'skill_names' | 'subagent_names',
): Promise<ProjectUsageIndex> {
  const conn = await getConnection();
  const rows = await queryRows(
    conn,
    `SELECT COALESCE(s.connector_id, ${sqlString(DEFAULT_CONNECTOR_ID)}) AS agent,
            COALESCE(s.project_cwd, '') AS project,
            t.name AS name,
            count(*) AS calls,
            count(DISTINCT t.session_id) AS sessions,
            strftime(max(t.ts), '%Y-%m-%dT%H:%M:%S.%gZ') AS last_used
     FROM (
       SELECT unnest(string_split(e.${column}, ',')) AS name, e.session_id, e.ts
       FROM events e
       WHERE e.type = 'assistant' AND ${toolCallRowsSql()} AND e.${column} <> ''
     ) t
     JOIN sessions s ON t.session_id = s.id
     WHERE t.name <> ''
     GROUP BY 1, 2, 3`,
  );
  const index: ProjectUsageIndex = new Map();
  for (const r of rows) {
    const rd = readRow(r, 'project-usage');
    const lastUsedAt = rd.str('last_used');
    const byProject = getOrSet(index, rd.str('agent'), () => new Map<string, Map<string, SkillUsage>>());
    const byName = getOrSet(byProject, rd.str('project'), () => new Map<string, SkillUsage>());
    byName.set(rd.str('name'), {
      calls: rd.num('calls'),
      sessions: rd.num('sessions'),
      ...(lastUsedAt ? { lastUsedAt } : {}),
    });
  }
  return index;
}

export function mergeUsage(hits: SkillUsage[]): SkillUsage | undefined {
  if (hits.length <= 1) return hits[0];
  const lastUsedAt = hits.map((u) => u.lastUsedAt).filter((t): t is string => !!t).sort().at(-1);
  return {
    calls: hits.reduce((n, u) => n + u.calls, 0),
    sessions: hits.reduce((n, u) => n + u.sessions, 0),
    ...(lastUsedAt ? { lastUsedAt } : {}),
  };
}
