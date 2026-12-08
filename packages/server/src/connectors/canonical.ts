/**
 * The canonical event contract, in ONE place.
 *
 * Connectors whose source format can't be projected per-row normalize a session
 * to a canonical NDJSON first (`prepare()`), then hand the indexer a `SELECT`
 * that reads it back. That contract used to be restated three times per
 * connector — a `CanonicalRow` interface, a `read_ndjson` column map, and a
 * SELECT list — across seven connectors, with nothing checking that the 21
 * columns agreed. Adding `tool_error_count` in schema v10 therefore meant
 * touching ~16 hand-maintained lists, where a miss produces silently wrong data
 * rather than a type error.
 *
 * Now {@link CANONICAL_COLUMNS} is the single source: the row type, the column
 * map, and the SELECT list are all derived from it.
 *
 * NOTE: the Claude Code connector deliberately does NOT use this. It projects
 * its raw JSONL directly (its own column map plus a LATERAL block aggregate),
 * so it has no cache file and no canonical row — see `claude-code/claude-code.ts`.
 */

import { sqlString } from '../db/duckdb.js';

/**
 * Canonical column → its DuckDB type in the cache NDJSON. Order is the contract:
 * the generated SELECT emits these columns in exactly this order, and the
 * indexer's `INSERT INTO events` (see `data/index.ts:loadFile`) selects them by
 * name on top of that.
 */
export const CANONICAL_COLUMNS = {
  file_path: 'VARCHAR',
  session_id: 'VARCHAR',
  uuid: 'VARCHAR',
  parent_uuid: 'VARCHAR',
  role: 'VARCHAR',
  type: 'VARCHAR',
  ts: 'TIMESTAMP',
  cwd: 'VARCHAR',
  git_branch: 'VARCHAR',
  model: 'VARCHAR',
  provider: 'VARCHAR',
  pricing_model: 'VARCHAR',
  input_tokens: 'BIGINT',
  output_tokens: 'BIGINT',
  cache_read_tokens: 'BIGINT',
  cache_write_tokens: 'BIGINT',
  cache_write_1h_tokens: 'BIGINT',
  service_tier: 'VARCHAR',
  speed: 'VARCHAR',
  is_sidechain: 'BOOLEAN',
  usage_only: 'BOOLEAN',
  tool_use_count: 'INTEGER',
  tool_names: 'VARCHAR',
  tool_error_count: 'INTEGER',
  tool_error_text: 'VARCHAR',
  skill_names: 'VARCHAR',
  subagent_names: 'VARCHAR',
  text_content: 'VARCHAR',
} as const;

/**
 * One row of a connector's canonical NDJSON — what `toCanonicalRows` returns.
 *
 * `provider` is optional because only pi/Codex/opencode record a serving
 * provider; `title` is optional and is NOT an events column at all — it rides
 * along in the same file for connectors that carry a real session title, read
 * back by {@link titlesProjectionSql}.
 */
export interface CanonicalRow {
  file_path: string;
  session_id: string;
  uuid: string;
  parent_uuid: string | null;
  role: string;
  type: string;
  ts: string;
  cwd: string;
  git_branch: string | null;
  model: string | null;
  /** Serving provider, when the source format records one (pi/Codex/opencode). */
  provider?: string | null;
  /**
   * Pricing override: when set, the cost expression prices this row at this
   * model instead of `model` — Codex's guardian-review usage rows, whose
   * `codex-auto-review` model is a backend alias with no client-side rate, are
   * priced at the parent thread's model at review time instead. NULL/omitted
   * for every other row.
   */
  pricing_model?: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  /**
   * Subset of `cache_write_tokens` billed at the 1-hour cache-TTL rate; only
   * the Claude Code connector fills this in (from `usage.cache_creation.
   * ephemeral_1h_input_tokens`), every other connector emits 0.
   */
  cache_write_1h_tokens: number;
  service_tier: string | null;
  /**
   * `'fast'` when the event was billed at premium fast-mode rates (Claude Code
   * `usage.speed: "fast"`, Codex's `priority` service tier); NULL otherwise.
   * Only Claude Code and Codex ever set this — every other connector emits NULL.
   */
  speed: string | null;
  is_sidechain: boolean;
  /**
   * TRUE for a row that carries usage but no thread content (Codex's guardian
   * review rows) — an explicit flag, not inferred from empty text/tool_use, so
   * a genuinely content-empty real turn (e.g. a Claude Code split-message row
   * holding only a signature-only thinking block) is never miscounted.
   * Omitted/undefined reads back FALSE (see `canonicalProjectionSql`).
   */
  usage_only?: boolean;
  tool_use_count: number;
  tool_names: string;
  /** NULL when the source format carries no error signal — distinct from 0. */
  tool_error_count: number | null;
  /** Failed tool_result bodies, newline-joined; NULL when the row has none. */
  tool_error_text: string | null;
  skill_names: string;
  /** Comma-joined `subagent_type` of canonical `Task`/`Agent` spawns ('' when none). */
  subagent_names: string;
  text_content: string;
  /**
   * Usage-dedup keys, read only by a projection built with `dedup: true`: the
   * billed call's id, shared by every copy of the row, and on a copy the
   * session it was copied from (FreeHand's fork copies the parent's journal).
   */
  message_id?: string | null;
  forked_from_session_id?: string | null;
  /** Session title; read by the aux projection, ignored by the events one. */
  title?: string;
  /**
   * Compaction metadata, set only on {@link COMPACTION_ROW_TYPE} rows (see
   * {@link compactionRow}); read by {@link compactionsProjectionSql}, ignored by
   * the events projection, which filters those rows out.
   */
  compaction_trigger?: string | null;
  compaction_pre_tokens?: number | null;
  compaction_post_tokens?: number | null;
}

/**
 * `type` of a cache row that records a context compaction rather than a
 * conversational event. Cache-internal: it is neither a Claude Code event type
 * nor an `events` row — the events projection excludes it by type.
 */
export const COMPACTION_ROW_TYPE = 'compaction';

/**
 * A cache row marking one context compaction (the normalizer's synthetic
 * `system`/`compact_boundary` event). Token/text columns are the canonical
 * zeros so the row is shape-identical to an event row in the NDJSON file.
 */
export function compactionRow(
  base: Pick<CanonicalRow, 'file_path' | 'session_id' | 'uuid' | 'parent_uuid' | 'ts' | 'cwd' | 'is_sidechain'>,
  meta: { trigger?: string; preTokens?: number; postTokens?: number } = {},
): CanonicalRow {
  return {
    ...base,
    role: 'system',
    type: COMPACTION_ROW_TYPE,
    git_branch: null,
    model: null,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cache_write_1h_tokens: 0,
    service_tier: null,
    speed: null,
    tool_use_count: 0,
    tool_names: '',
    tool_error_count: null,
    tool_error_text: null,
    skill_names: '',
    subagent_names: '',
    text_content: '',
    compaction_trigger: meta.trigger ?? null,
    compaction_pre_tokens: meta.preTokens ?? null,
    compaction_post_tokens: meta.postTokens ?? null,
  };
}

/**
 * Shared `read_ndjson` options. `ignore_errors=true` skips a malformed line
 * instead of failing the whole file (and with it the reindex pass); the large
 * `maximum_object_size` covers transcripts with inlined base64 images.
 */
const READ_OPTS = "format='newline_delimited', maximum_object_size=268435456, ignore_errors=true";

/** Cache columns outside the events contract, read only by a `dedup` projection. */
const DEDUP_COLUMNS = { message_id: 'VARCHAR', forked_from_session_id: 'VARCHAR' } as const;

type CacheColumn = keyof typeof CANONICAL_COLUMNS | keyof typeof DEDUP_COLUMNS;
const CACHE_COLUMNS: Record<CacheColumn, string> = { ...CANONICAL_COLUMNS, ...DEDUP_COLUMNS };

/** `columns={...}` map for the given canonical (or dedup) columns. */
function columnsMap(names: readonly CacheColumn[]): string {
  const entries = names.map((n) => `${n}:'${CACHE_COLUMNS[n]}'`);
  return `columns={${entries.join(', ')}}`;
}

/**
 * The events projection for a cache-backed connector: reads its canonical NDJSON
 * and emits the columns `loadFile` expects.
 *
 * `provider` and the dedup keys are the per-connector variations. A column the
 * connector doesn't record is left out of the column map and selected as a NULL
 * literal, so the output shape is identical either way. `message_id` and
 * `forked_from_session_id` feed the usage-dedup election; most of these formats
 * accumulate usage once per call in their normalizers and leave them NULL, and
 * only a format whose sessions copy each other's calls sets `dedup`.
 * `entrypoint` is always NULL too: no cache-backed format records the client a session ran from (`SURFACE_SIGNAL`). `usage_only`
 * is coalesced to FALSE here so the (rare) connector/row that sets it doesn't
 * leave every other row NULL.
 */
export function canonicalProjectionSql(
  cachePath: string,
  opts: { provider: boolean; dedup?: boolean },
): string {
  const names = [
    ...(Object.keys(CANONICAL_COLUMNS) as CacheColumn[]).filter((n) => n !== 'provider' || opts.provider),
    ...(opts.dedup ? (Object.keys(DEDUP_COLUMNS) as CacheColumn[]) : []),
  ];
  const dedupSql = opts.dedup
    ? 'message_id, forked_from_session_id'
    : 'CAST(NULL AS VARCHAR) AS message_id, CAST(NULL AS VARCHAR) AS forked_from_session_id';
  const selected = Object.keys(CANONICAL_COLUMNS).map((n) => {
    if (n === 'provider' && !opts.provider) return 'CAST(NULL AS VARCHAR) AS provider';
    if (n === 'usage_only') return 'COALESCE(usage_only, FALSE) AS usage_only';
    return n;
  });
  // Compaction rows share the file (see compactionRow) but are not events.
  // This filter is the contract: a `toCanonicalRows` must only ever emit
  // user/assistant rows plus COMPACTION_ROW_TYPE — any other `type` would
  // silently vanish from `events` here rather than fail.
  return `
    SELECT
      ${selected.join(', ')},
      ${dedupSql},
      CAST(NULL AS VARCHAR) AS entrypoint
    FROM read_ndjson(${sqlString(cachePath)}, ${READ_OPTS}, ${columnsMap(names)})
    WHERE type IN ('user', 'assistant')`;
}

/**
 * The `compactions` aux projection for a cache-backed connector: the
 * {@link compactionRow}s of the file, in the `compactions` table's column order.
 */
export function compactionsProjectionSql(cachePath: string): string {
  return `
      SELECT file_path, session_id, uuid, ts, COALESCE(is_sidechain, FALSE) AS is_sidechain,
             compaction_trigger AS trigger, compaction_pre_tokens AS pre_tokens,
             compaction_post_tokens AS post_tokens
      FROM read_ndjson(${sqlString(cachePath)}, ${READ_OPTS},
        columns={file_path:'VARCHAR', session_id:'VARCHAR', uuid:'VARCHAR', type:'VARCHAR',
                 ts:'TIMESTAMP', is_sidechain:'BOOLEAN', compaction_trigger:'VARCHAR',
                 compaction_pre_tokens:'BIGINT', compaction_post_tokens:'BIGINT'})
      WHERE type = '${COMPACTION_ROW_TYPE}' AND session_id IS NOT NULL`;
}

/**
 * The `titles` aux projection for a connector whose canonical rows carry a real
 * session title (Copilot's workspace name, Junie's taskName, opencode's and
 * Grok's stored titles). Latest non-empty title in the file wins; an empty
 * result simply leaves the first-user-message fallback in place.
 */
export function titlesProjectionSql(cachePath: string): string {
  return `
      SELECT session_id, last(title) AS title
      FROM read_ndjson(${sqlString(cachePath)}, ${READ_OPTS},
        columns={session_id:'VARCHAR', title:'VARCHAR'})
      WHERE session_id IS NOT NULL AND title IS NOT NULL AND title <> ''
      GROUP BY session_id`;
}
