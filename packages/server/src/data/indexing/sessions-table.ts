import type { DuckDBConnection } from '@duckdb/node-api';
import { NO_PROJECT_CWD } from '../../connectors/canonical.js';
import { connectors } from '../../connectors/registry.js';
import { costSumSql } from '../../db/counting-rules.js';
import { STAGE_DB, queryRows, sqlString } from '../../db/duckdb.js';
import { connectorsWhoseCopiesNameOwnClient } from '../agents/capabilities.js';
import { projectCwdSql } from '../projects/id.js';
import { applyProjectLinks, recordRemoteCwds } from '../projects/links.js';
import { applyFallbackTitles, markFallbackTitlesCurrent } from './fallback-titles.js';
import { hasRemoteMachine } from '../projects/machines.js';

const TOUCHED_CALLS = `SELECT message_id FROM ${STAGE_DB}.touched_calls`;

/** Elects only the billed calls that the loaded files hold or lost, and returns every session that holds one. */
export async function electLoadedUsage(conn: DuckDBConnection, paths: string[], lostCalls: string[]): Promise<string[]> {
  const loaded = `file_path IN (${paths.map(sqlString).join(', ')})`;
  const lost = lostCalls.length > 0 ? `UNION VALUES ${lostCalls.map((id) => `(${sqlString(id)})`).join(', ')}` : '';
  await conn.run(`
    CREATE OR REPLACE TABLE ${STAGE_DB}.touched_calls AS
    SELECT DISTINCT message_id FROM events WHERE ${loaded} AND message_id IS NOT NULL ${lost}
  `);
  await electCanonicalUsage(conn, {
    rows: `WHERE ${loaded} OR message_id IN (${TOUCHED_CALLS})`,
    calls: `AND message_id IN (${TOUCHED_CALLS})`,
  });
  const rows = await queryRows(conn, `SELECT DISTINCT session_id FROM events WHERE message_id IN (${TOUCHED_CALLS})`);
  return rows.map((r) => String(r.session_id));
}

export async function electCanonicalUsage(
  conn: DuckDBConnection,
  only: { rows: string; calls: string } = { rows: '', calls: '' },
): Promise<void> {
  await conn.run(`
    UPDATE events SET usage_canonical = (message_id IS NULL AND forked_from_session_id IS NULL)
    ${only.rows}
  `);
  await conn.run(`
    UPDATE events SET usage_canonical = TRUE
    FROM (
      SELECT file_path, uuid, message_id,
             row_number() OVER (
               PARTITION BY message_id
               ORDER BY (forked_from_session_id IS NOT NULL) ASC,
                        output_tokens DESC,
                        file_path, uuid
             ) AS rn
      FROM events
      WHERE message_id IS NOT NULL ${only.calls}
    ) w
    WHERE events.file_path = w.file_path
      AND events.uuid = w.uuid
      AND events.message_id = w.message_id
      AND w.rn = 1
  `);
}

// A fork without a turn of its own, or a session of which only a subagent is left, has no other row to ask.
const CLIENT_SQL = `COALESCE(ss.surface, CASE WHEN src.connector_id IN (${
  connectorsWhoseCopiesNameOwnClient().map(sqlString).join(', ') || 'NULL'
}) THEN a.any_client END)`;

function projectSql({ cwd, surface, agent }: { cwd: string; surface: string; agent: string }): string {
  const branches = connectors.flatMap((c) =>
    c.outsideProjectSql
      ? [`WHEN ${agent} = ${sqlString(c.id)} AND ${c.outsideProjectSql(cwd, surface)} THEN ${sqlString(NO_PROJECT_CWD)}`]
      : [],
  );
  return branches.length > 0 ? `CASE ${branches.join(' ')} ELSE ${cwd} END` : cwd;
}

export async function rebuildSessions(
  conn: DuckDBConnection,
  localMachineId: string,
  only: string[] | null = null,
): Promise<void> {
  if (only?.length === 0) return;
  const ids = only?.map(sqlString).join(', ');
  const scoped = (lead: 'WHERE' | 'AND', column = 'session_id'): string => (ids ? `${lead} ${column} IN (${ids})` : '');
  await conn.run(`DELETE FROM sessions ${scoped('WHERE', 'id')}`);
  await conn.run(`
    INSERT INTO sessions
    WITH file_size AS (
      SELECT session_id, sum(greatest(size_bytes, 0)) AS size_bytes
      FROM files WHERE session_id IS NOT NULL ${scoped('AND')} GROUP BY session_id
    ),
    session_source AS (
      -- Through events, not files.session_id: that column names one session
      -- per file, so a session that is never a file's first row has no file
      -- there, and neither has one whose file was rewritten and failed to load.
      -- Deterministic when a session spans machines: the local machine
      -- first, then the lowest id.
      SELECT e.session_id,
             min(f.connector_id) AS connector_id,
             arg_min(f.machine_id, (f.machine_id IS DISTINCT FROM ${sqlString(localMachineId)}, f.machine_id)) AS machine_id
      FROM (SELECT DISTINCT session_id, file_path FROM events ${scoped('WHERE')}) e
      JOIN files f ON f.path = e.file_path
      GROUP BY e.session_id
    ),
    modal_cwd AS (
      -- Votes over ALL rows, subagents included: a main-thread-only vote was
      -- measured to move root sessions into subdirectory projects.
      SELECT session_id, cwd FROM (
        SELECT session_id, cwd,
               -- The trailing cwd is the tie-break, not decoration: on a count
               -- tie DuckDB is free to order either way, and it does — a tied
               -- session was observed flipping between projects across
               -- evaluations of the SAME data, moving it (and its cost) between
               -- projects from one pass to the next.
               row_number() OVER (PARTITION BY session_id ORDER BY count(*) DESC, cwd) AS rn
        FROM (
          SELECT session_id, ${projectCwdSql('cwd')} AS cwd FROM events WHERE cwd IS NOT NULL ${scoped('AND')}
        ) GROUP BY session_id, cwd
      ) WHERE rn = 1
    ),
    start_cwd AS (
      -- Claude Code files a transcript under the slug of the directory it
      -- started in, so resume must run there, not in the folded/modal cwd.
      -- Main-thread rows first; any row only when the main thread has none.
      -- An aggregate, not a window sort: the tuple compares field by field
      -- (false < true); ts IS NULL puts NULL-ts rows last explicitly, and two
      -- NULL ts compare equal, so uuid still breaks the tie.
      SELECT session_id, arg_min(cwd, (is_sidechain, ts IS NULL, ts, uuid)) AS cwd
      FROM events WHERE cwd IS NOT NULL ${scoped('AND')}
      GROUP BY session_id
    ),
    last_turn AS (
      -- Context at the session's last main-thread turn: the prompt size
      -- (input + cache read + cache write) of the newest assistant row that
      -- carries one, and that row's model. Deliberately NOT filtered by
      -- usage_canonical — context is the size of ONE prompt, not a sum, and the
      -- per-content-block rows of a single call all repeat the same usage, so
      -- the uuid tie-break below picks an identical value either way. (The
      -- tie-break is lexicographic. A ts tie between DIFFERENT calls needs a
      -- coarse clock; a connector with one and prompt-sized usage must give
      -- its rows uuids that sort in append order.)
      SELECT session_id, context_tokens, context_model FROM (
        SELECT session_id,
               input_tokens + cache_read_tokens + cache_write_tokens AS context_tokens,
               model AS context_model,
               row_number() OVER (
                 PARTITION BY session_id ORDER BY ts DESC NULLS LAST, uuid DESC
               ) AS rn
        FROM events
        WHERE type = 'assistant' AND NOT is_sidechain
          AND input_tokens + cache_read_tokens + cache_write_tokens > 0
          ${scoped('AND')}
      ) WHERE rn = 1
    ),
    compaction_counts AS (
      -- Main thread only: a subagent compacting is visible in its own thread,
      -- but counting it would inflate the session's number confusingly.
      SELECT session_id, count(*) AS compaction_count
      FROM compactions WHERE NOT is_sidechain ${scoped('AND')} GROUP BY session_id
    ),
    session_surface AS (
      -- The surface the session STARTED from, so a session resumed in another
      -- client stays in one filter bucket; ties break on the value. Main-thread
      -- rows only, and never a fork copy: it repeats the origin's entrypoint at
      -- the origin's timestamps, so a CLI session forked in the desktop app
      -- would otherwise read as started from cli. Same aggregate shape as
      -- start_cwd.
      SELECT session_id, arg_min(entrypoint, (ts IS NULL, ts, entrypoint)) AS surface
      FROM events
      WHERE entrypoint IS NOT NULL AND NOT is_sidechain AND forked_from_session_id IS NULL
        ${scoped('AND')}
      GROUP BY session_id
    ),
    agg AS (
      SELECT
        session_id,
        min(ts) AS started_at,
        max(ts) AS ended_at,
        -- usage_only rows (Codex guardian reviews) are accounting, not a turn a
        -- reader would see.
        count(*) FILTER (WHERE NOT usage_only) AS message_count,
        -- Per-row count: fork copies excluded, the usage election NOT applied
        -- (it would drop the tool_use rows of every split message). See THE RULE
        -- in db/counting-rules.ts.
        COALESCE(sum(tool_use_count) FILTER (WHERE forked_from_session_id IS NULL), 0) AS tool_call_count,
        -- Usage/cost SUMs filter on usage_canonical so a single billed API call
        -- (written as many content-block rows, or copied by a fork) is counted
        -- once; COALESCE guards a session whose every usage row is non-canonical.
        COALESCE(sum(input_tokens) FILTER (WHERE usage_canonical), 0) AS input_tokens,
        COALESCE(sum(output_tokens) FILTER (WHERE usage_canonical), 0) AS output_tokens,
        COALESCE(sum(cache_read_tokens) FILTER (WHERE usage_canonical), 0) AS cache_read_tokens,
        COALESCE(sum(cache_write_tokens) FILTER (WHERE usage_canonical), 0) AS cache_write_tokens,
        COALESCE(${costSumSql('sum(cost_usd) FILTER (WHERE usage_canonical)')}, 0) AS total_cost_usd,
        -- A usage_only sidechain row must not flip the "N subagents" chip on
        -- with nothing for it to point at.
        bool_or(is_sidechain AND NOT usage_only) AS has_sidechain,
        arg_min(entrypoint, (is_sidechain, ts IS NULL, ts, entrypoint)) AS any_client,
        list_sort(list_distinct(list(model) FILTER (WHERE model IS NOT NULL))) AS model_list,
        list_sort(list_distinct(list(provider) FILTER (WHERE provider IS NOT NULL))) AS provider_list
      FROM events ${scoped('WHERE')} GROUP BY session_id
    )
    SELECT
      a.session_id AS id,
      ${projectSql({ cwd: 'mc.cwd', surface: CLIENT_SQL, agent: 'src.connector_id' })} AS project_cwd,
      -- Real stored ai-title only; the cleaned first-message fallback (and the
      -- title_derived flag) is applied by applyFallbackTitles below.
      COALESCE(NULLIF(t.title, ''), '') AS title,
      FALSE AS title_derived,
      a.started_at,
      a.ended_at,
      a.message_count,
      a.tool_call_count,
      a.input_tokens + a.output_tokens + a.cache_read_tokens + a.cache_write_tokens AS total_tokens,
      a.total_cost_usd,
      a.input_tokens,
      a.output_tokens,
      a.cache_read_tokens,
      a.cache_write_tokens,
      array_to_string(a.model_list, ',') AS models,
      array_to_string(a.provider_list, ',') AS providers,
      NULL AS git_branch,
      p.pr_url,
      COALESCE(fs.size_bytes, 0) AS size_bytes,
      a.has_sidechain,
      src.connector_id,
      lt.context_tokens,
      lt.context_model,
      COALESCE(cc.compaction_count, 0) AS compaction_count,
      stc.cwd,
      ${CLIENT_SQL} AS surface,
      src.machine_id
    FROM agg a
    LEFT JOIN modal_cwd mc ON mc.session_id = a.session_id
    LEFT JOIN start_cwd stc ON stc.session_id = a.session_id
    LEFT JOIN titles t ON t.session_id = a.session_id
    LEFT JOIN pr_links p ON p.session_id = a.session_id
    LEFT JOIN file_size fs ON fs.session_id = a.session_id
    LEFT JOIN last_turn lt ON lt.session_id = a.session_id
    LEFT JOIN compaction_counts cc ON cc.session_id = a.session_id
    LEFT JOIN session_surface ss ON ss.session_id = a.session_id
    LEFT JOIN session_source src ON src.session_id = a.session_id
  `);

  await conn.run(`
    UPDATE sessions s SET git_branch = (
      SELECT git_branch FROM events e
      WHERE e.session_id = s.id AND e.git_branch IS NOT NULL
      ORDER BY ts DESC NULLS LAST, uuid DESC, git_branch LIMIT 1
    )
    ${scoped('WHERE', 's.id')}
  `);

  await applyFallbackTitles(conn, only);
  await recordRemoteCwds(conn, localMachineId, only);
  await applyProjectLinks(conn, localMachineId, hasRemoteMachine());
  // Last: stale titles can be the only reason for this rebuild, and a restart must repeat one that stopped halfway.
  if (only === null) await markFallbackTitlesCurrent(conn);
}
