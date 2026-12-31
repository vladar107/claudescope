import type { DuckDBConnection } from '@duckdb/node-api';
import { queryRows, sqlString } from '../../src/db/duckdb.js';
import type { SearchCall } from './calls.js';
import { sqlList } from './past.js';

const DEFAULT_BRANCHES = ['main', 'master', 'HEAD'];
// A file that this many sessions edited (a changelog, an index of plans) relates nothing.
const HUB_SESSIONS = 10;

/** One row per session and file, branch, ticket worktree or PR it touched, with the time of the first touch. */
export async function buildLinks(conn: DuckDBConnection): Promise<void> {
  // The Kaneo dispatcher makes its worktrees in .kaneo/<ticket>/wt.
  const worktree = String.raw`'[/\\](\.kaneo[/\\][^/\\]+[/\\]wt|\.claude[/\\]worktrees[/\\][^/\\]+)'`;
  // A synced copy of the repository lies under another home.
  const fold = (col: string): string => `regexp_replace(regexp_replace(${col}, ${worktree}, ''), '^/(Users|home)/[^/]+', '~')`;
  await conn.run(`CREATE OR REPLACE TEMP TABLE eval_links AS
    SELECT session_id, 'file' AS kind, ${fold('file_path')} AS key, min(ts) AS ts FROM file_edits GROUP BY ALL
    UNION ALL
    SELECT e.session_id, 'branch', ${fold('s.project_cwd')} || ' ' || e.git_branch, min(e.ts)
    FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE e.git_branch NOT IN ${sqlList(DEFAULT_BRANCHES)} GROUP BY ALL
    UNION ALL
    SELECT session_id, 'ticket', lower(regexp_extract(cwd, '[/\\\\]\\.kaneo[/\\\\]([^/\\\\]+)[/\\\\]wt', 1)), min(ts)
    FROM events WHERE contains(cwd, '.kaneo') AND regexp_matches(cwd, '\\.kaneo[/\\\\][^/\\\\]+[/\\\\]wt') GROUP BY ALL
    UNION ALL
    -- When the PR was opened is not recorded, only that the session had it at its end.
    SELECT p.session_id, 'pr', p.pr_url, s.ended_at FROM pr_links p JOIN sessions s ON s.id = p.session_id
    WHERE p.pr_url IS NOT NULL`);
}

/** Sessions that share a file, a branch, a ticket or a PR with one of `seeds`, the closest first. */
export async function relatedSessions(conn: DuckDBConnection, seeds: string[], at: string): Promise<string[]> {
  if (seeds.length === 0) return [];
  const rows = await queryRows(
    conn,
    `WITH past AS (SELECT * FROM eval_links WHERE ts < ${sqlString(at)}::TIMESTAMPTZ AT TIME ZONE 'UTC'),
     keys AS (SELECT kind, key, count(*) AS n FROM past GROUP BY ALL HAVING count(*) BETWEEN 2 AND ${HUB_SESSIONS})
     SELECT other.session_id, sum(1.0 / n) AS weight
     FROM past seed JOIN keys USING (kind, key) JOIN past other USING (kind, key)
     WHERE seed.session_id IN ${sqlList(seeds)} AND other.session_id NOT IN ${sqlList(seeds)}
     GROUP BY 1 ORDER BY weight DESC, 1`,
  );
  return rows.map((r) => String(r.session_id));
}

/** The sessions behind the file names, branches, tickets and PR numbers that the query spells out. Null without any. */
export async function facetSessions(conn: DuckDBConnection, call: SearchCall): Promise<Set<string> | null> {
  const conditions: string[] = [];
  for (const raw of call.query.split(/\s+/)) {
    const word = raw.replace(/^["'`([]+|["'`)\],:;]+$/g, '').toLowerCase();
    if (/^[\w./@-]*\.[a-z]{1,5}$/.test(word) || /^[\w.@-]+(\/[\w.@-]+)+\/?$/.test(word)) {
      const path = sqlString(`/${word.replace(/^\.?\//, '').replace(/\/$/, '')}`);
      conditions.push(`kind = 'file' AND (ends_with(lower(key), ${path}) OR contains(lower(key), ${path} || '/'))`);
      conditions.push(`kind = 'branch' AND ends_with(lower(key), ' ' || ${sqlString(word)})`);
    } else if (/^[a-z]{2,5}-\d+$/.test(word)) {
      conditions.push(`kind = 'branch' AND regexp_matches(lower(key), ${sqlString(`[ /]${word}(-|$)`)})`);
      conditions.push(`kind = 'ticket' AND key = ${sqlString(word)}`);
    } else if (/^\d{4}$/.test(word)) {
      // The number of a plan stands in the name of its file and of its branch.
      conditions.push(`kind = 'file' AND contains(key, ${sqlString(`/${word}-`)})`);
      conditions.push(`kind = 'branch' AND regexp_matches(key, ${sqlString(`[-/ ]${word}(-|$)`)})`);
    }
  }
  for (const m of call.query.matchAll(/(?:#|\bPR\s+#?|\bpull request\s+#?)(\d+)\b/gi)) {
    conditions.push(`kind = 'pr' AND ends_with(key, ${sqlString(`/${m[1]}`)})`);
  }
  if (conditions.length === 0) return null;
  const rows = await queryRows(
    conn,
    `SELECT DISTINCT session_id FROM eval_links
     WHERE ts < ${sqlString(call.ts)}::TIMESTAMPTZ AT TIME ZONE 'UTC' AND (${conditions.map((c) => `(${c})`).join(' OR ')})
     ORDER BY session_id`,
  );
  return new Set(rows.map((r) => String(r.session_id)));
}
