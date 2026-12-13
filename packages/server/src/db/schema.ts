/**
 * DuckDB schema for the index store.
 *
 * The index keeps each session's `message` as JSON only transiently (during
 * load); persisted tables are FULLY FLATTENED so the API layer never has to
 * re-parse JSON at query time. An `fts` index over {@link events}.textContent
 * is rebuilt after every load.
 *
 * Tables:
 *  - files:    one row per indexed `*.jsonl` file. Tracks mtime+size so the
 *              indexer can skip unchanged files (incremental reindex).
 *  - events:   one row per conversational (user/assistant) event, with usage,
 *              per-event cost, and extracted plain text for full-text search.
 *  - sessions: derived per-session metadata (counts, totals, time span, etc).
 *  - pr_links: pr-link events keyed by sessionId.
 *  - titles:   ai-title events keyed by sessionId (latest wins).
 *  - machines: the local machine and every valid mirror machine.
 *  - shadowed_sessions: (file, session) pairs dropped because another
 *              machine's copy of the session won.
 */

// Bump when a persisted table shape changes — OR when derivation logic changes
// the persisted derived values (e.g. how a title or the FTS text is computed),
// so existing indexes pick up the new output. On a version mismatch the index
// (a derived cache) is discarded and rebuilt from source — see db/duckdb.ts.
// v5: Codex title fallback (first user message) + `<image …>` placeholder strip.
// v6: usage dedup by billed API call (message_id / forked_from_session_id / usage_canonical).
// v7: fallback title cleaning (strip markup/wrapper blobs) + `title_derived` flag.
// v8: per-event tool_names (comma-joined canonical tool names) for the tool-usage breakdown.
// v9: subagent embedding for codex/pi/opencode/copilot — child transcripts re-key
//     to their root session (is_sidechain), so stale child-as-session rows must go.
// v10: code-impact analytics — per-tool-call `file_edits` rows (extracted at
//      index time from the assembled thread) + nullable `events.tool_error_count`
//      (NULL = the source format carries no error signal, distinct from 0).
// v11: provider-aware cost — events.provider + sessions.providers; providers
//      listed in pricing 'providers' zero-rate at index time.
// v12: Codex fallback titles skip the injected AGENTS/environment bootstrap.
// v13: fallback titles skip complete synthetic command/system turns for every connector.
// v14: FTS retains numeric terms for versions, issue keys, and other identifiers.
// v15: Codex guardian approval-review rollouts are excluded from persisted events.
// v16: Codex current-format subagent linkage and structured tool outputs change
//      derived tool errors/file edits, so unchanged normalized rows must rebuild.
// v17: Codex pathless bootstrap headings and current guardian-review rollouts
//      change persisted fallback titles and indexed sessions.
// v18: current Codex exec-wrapped apply_patch calls populate canonical file edits.
// v19: per-event tool_error_text (failed tool_result bodies) and skill_names,
//      indexed for literal search and the skill-usage breakdown.
// v20: context & compactions — `compactions` aux table (one row per context
//      compaction, per file) + sessions.context_tokens / context_model /
//      compaction_count derived at rebuild.
// v21: pr_links admits only http(s) URLs (pr_url is rendered as a link).
// v22: FTS keyed by a unique per-row doc_id = hash(file_path, uuid) so the
//      connection-wide scalar-subquery relaxation can go.
// v23: skill_names also derived from SKILL.md reads (Codex, pi, Copilot,
//      Antigravity) and from opencode's / Junie's native skill calls, which now
//      map to canonical `Skill` — existing rows must be re-normalized.
// v24: events.cache_write_1h_tokens (the 1-hour-TTL subset of cache_write_tokens,
//      Claude Code only) splits cost between the 1h and 5m cache-write rates.
// v25: Codex guardian-review rollouts now contribute usage-only events (re-keyed
//      to the parent session, flagged `events.usage_only` and priced via the new
//      nullable `events.pricing_model` override) instead of being dropped outright.
// v26: events.speed ('fast' | NULL) — Claude Code fast-mode and Codex priority-tier
//      usage now price at exact-id-only fast rates instead of standard ones.
// v27: events.subagent_names — the subagent_type of canonical Task/Agent spawns,
//      for the subagent-usage breakdown on the Extensions page.
// v28: project_cwd votes on the cwd with Claude Code worktrees folded into their
//      repo; sessions.cwd (the starting directory, for resume); custom-title wins
//      over ai-title; events.entrypoint + sessions.surface ("started from").
// v29: sync multi-root indexing — files.machine_id + sessions.machine_id, the
//      `machines` table, and `shadowed_sessions` for one-copy-per-session.
// v30: Antigravity CLI re-normalization — subagents re-key under their parent,
//      tool results pair with their calls, compactions become rows, CLI file
//      edits reach `file_edits`, and responses carry their token usage.
// v31: Antigravity failed GENERIC results set `is_error`, so tool_error_count
//      becomes a number for existing Antigravity rows.
// v33: Codex, Copilot and FreeHand MCP calls name their server — direct calls
//      in tool_names, calls made from a wrapper in events.nested_tool_names
//      (`mcp__<server>__<tool>`), so existing rows must be re-normalized.
// v35: FreeHand legacy apply_patch calls that applied populate `file_edits`.
// v36: refusals reach the failed result's text — opencode keeps `state.error`,
//      Codex flags bare refusal answers and failed `exec` scripts as `is_error`,
//      and Copilot projects each denial kind to its own text.
// v37: file_edits fork dedup keys on the billed call's message_id when present,
//      so FreeHand fork copies (session-prefixed ids) count once.
export const SCHEMA_VERSION = 37;

/** All DDL statements, executed in order at startup. Idempotent. */
export const SCHEMA_DDL: readonly string[] = [
  // Key/value table holding the schema signature this DB was built with, so a
  // version OR shape change forces a rebuild (see db/duckdb.ts).
  `CREATE TABLE IF NOT EXISTS meta (key VARCHAR PRIMARY KEY, value VARCHAR)`,

  `CREATE TABLE IF NOT EXISTS files (
     path         VARCHAR PRIMARY KEY,
     mtime_ms     BIGINT  NOT NULL,
     size_bytes   BIGINT  NOT NULL,
     session_id   VARCHAR,
     project_cwd  VARCHAR,
     connector_id VARCHAR,
     indexed_at   TIMESTAMP DEFAULT now(),
     -- Machine the file was recorded on: the local id for a native root, the
     -- mirror dir's id for a file under mirror/<id>/.
     machine_id   VARCHAR
   )`,

  `CREATE TABLE IF NOT EXISTS events (
     file_path    VARCHAR NOT NULL,
     session_id   VARCHAR NOT NULL,
     uuid         VARCHAR,
     parent_uuid  VARCHAR,
     role         VARCHAR,
     type         VARCHAR NOT NULL,
     ts           TIMESTAMP,
     cwd          VARCHAR,
     git_branch   VARCHAR,
     model        VARCHAR,
     -- Model provider recorded by the agent (pi/codex/opencode); NULL when the
     -- format has no provider signal.
     provider     VARCHAR,
     -- Pricing override: COALESCE(pricing_model, model) is what the cost
     -- expression rates against. NULL for every row except Codex's guardian
     -- review usage, priced at the parent thread's model instead of the
     -- unpriceable codex-auto-review backend alias.
     pricing_model VARCHAR,
     input_tokens        BIGINT DEFAULT 0,
     output_tokens       BIGINT DEFAULT 0,
     cache_read_tokens   BIGINT DEFAULT 0,
     cache_write_tokens  BIGINT DEFAULT 0,
     -- Subset of cache_write_tokens billed at the 1-hour cache-TTL rate (Claude
     -- Code only; every other connector emits 0). cache_write_tokens itself stays
     -- the total, so token displays and the cache-hit ratio are unaffected.
     cache_write_1h_tokens BIGINT DEFAULT 0,
     service_tier VARCHAR,
     -- 'fast' when billed at premium fast-mode rates (Claude Code usage.speed,
     -- Codex's priority service tier); NULL otherwise.
     speed VARCHAR,
     is_sidechain BOOLEAN DEFAULT FALSE,
     -- TRUE for a usage-only row with no thread content (Codex's guardian
     -- review rows) — excluded from sessions.message_count/has_sidechain.
     usage_only   BOOLEAN DEFAULT FALSE,
     tool_use_count INTEGER DEFAULT 0,
     tool_names   VARCHAR DEFAULT '',
     cost_usd     DOUBLE DEFAULT 0,
     text_content VARCHAR,
     message_id   VARCHAR,
     forked_from_session_id VARCHAR,
     usage_canonical BOOLEAN DEFAULT TRUE,
     -- Failed tool calls on the row (tool_result blocks with is_error). NULL when
     -- the source format has no error signal (Junie, Antigravity) — not 0.
     tool_error_count INTEGER,
     -- Bodies of those failed tool_results, newline-joined and capped per event.
     -- Indexed so a literal search finds an error the assistant never restated;
     -- NULL when the row carries no failed result.
     tool_error_text VARCHAR,
     -- Comma-joined skill argument of canonical Skill tool calls, shaped like
     -- tool_names, which on its own only ever says "Skill".
     skill_names     VARCHAR DEFAULT '',
     -- Comma-joined subagent_type of canonical Task/Agent spawns, one entry per
     -- spawn, shaped like skill_names.
     subagent_names  VARCHAR DEFAULT '',
     -- Raw client the row was written from (Claude Code's entrypoint: cli,
     -- claude-desktop, ...); NULL for agents that record none. Feeds
     -- sessions.surface.
     entrypoint      VARCHAR,
     -- Comma-joined MCP calls (mcp__<server>__<tool>) a wrapper call on the
     -- row made: a Codex exec script, a FreeHand "freehand mcp call" command.
     -- Kept out of tool_names, which counts one entry per tool_use block.
     nested_tool_names VARCHAR DEFAULT '',
     -- FTS document key: hash(file_path, uuid), unique per row because
     -- (file_path, uuid) is — a fork/resume copy repeats the uuid, but in
     -- ANOTHER file. Keep it LAST: loadFile stages by column order.
     doc_id          UBIGINT
   )`,

  `CREATE TABLE IF NOT EXISTS sessions (
     id            VARCHAR PRIMARY KEY,
     project_cwd   VARCHAR,
     title         VARCHAR,
     -- TRUE when title was derived from the first user message (cleaned) rather
     -- than a real stored title -- lets the UI mark it "from first message".
     title_derived BOOLEAN DEFAULT FALSE,
     started_at    TIMESTAMP,
     ended_at      TIMESTAMP,
     message_count BIGINT DEFAULT 0,
     tool_call_count BIGINT DEFAULT 0,
     total_tokens  BIGINT DEFAULT 0,
     total_cost_usd DOUBLE DEFAULT 0,
     input_tokens  BIGINT DEFAULT 0,
     output_tokens BIGINT DEFAULT 0,
     cache_read_tokens  BIGINT DEFAULT 0,
     cache_write_tokens BIGINT DEFAULT 0,
     models        VARCHAR,
     providers     VARCHAR,
     git_branch    VARCHAR,
     pr_url        VARCHAR,
     size_bytes    BIGINT DEFAULT 0,
     has_sidechain BOOLEAN DEFAULT FALSE,
     connector_id  VARCHAR,
     -- Prompt size (input + cache read + cache write) of the LAST main-thread
     -- assistant row with usage — the session's context as of that turn — and
     -- that row's model (for the window lookup). NULL when no such row.
     context_tokens BIGINT,
     context_model  VARCHAR,
     -- Main-thread rows in the compactions table. 0 for agents with no marker: the API
     -- layer turns that into "unavailable" via the connector capability map.
     compaction_count BIGINT DEFAULT 0,
     -- Raw directory the session started in (earliest main-thread cwd), which
     -- resume runs from; project_cwd is the folded modal cwd used for grouping.
     cwd           VARCHAR,
     -- Raw client the session was started from (the earliest main-thread
     -- events.entrypoint). NULL when the agent records none.
     surface       VARCHAR,
     -- Machine of the session's files (local first, then the lowest id).
     machine_id    VARCHAR
   )`,

  `CREATE TABLE IF NOT EXISTS pr_links (
     session_id  VARCHAR PRIMARY KEY,
     pr_number   BIGINT,
     pr_repository VARCHAR,
     pr_url      VARCHAR
   )`,

  `CREATE TABLE IF NOT EXISTS titles (
     session_id VARCHAR PRIMARY KEY,
     title      VARCHAR
   )`,

  // One row per context compaction, filled by each connector's `compactions`
  // aux projection (Claude Code reads its raw `compact_boundary` system rows;
  // cache-backed connectors write `type: 'compaction'` rows into their NDJSON
  // cache). Keyed by FILE, like events: a reload of one file replaces exactly
  // its rows, so a subagent file's compactions survive the parent's reload.
  // trigger/pre/post are NULL when the agent records no metadata.
  `CREATE TABLE IF NOT EXISTS compactions (
     file_path    VARCHAR NOT NULL,
     session_id   VARCHAR NOT NULL,
     uuid         VARCHAR,
     ts           TIMESTAMP,
     is_sidechain BOOLEAN DEFAULT FALSE,
     trigger      VARCHAR,
     pre_tokens   BIGINT,
     post_tokens  BIGINT
   )`,

  // One row per edit-bearing tool call (canonical Edit/MultiEdit/Write),
  // extracted at index time from the assembled thread (see data/file-edits.ts).
  // Rows are deleted/re-extracted per SESSION (the extraction unit — a session
  // spans its main + subagent files). Fork/resume copies duplicate calls across
  // sessions; `edit_canonical` marks one row per copied call and file as the
  // counted one (see electCanonicalEdits), mirroring usage_canonical.
  `CREATE TABLE IF NOT EXISTS file_edits (
     session_id   VARCHAR NOT NULL,
     uuid         VARCHAR,
     tool_use_id  VARCHAR DEFAULT '',
     ts           TIMESTAMP,
     is_sidechain BOOLEAN DEFAULT FALSE,
     tool_name    VARCHAR,
     file_path    VARCHAR NOT NULL,
     additions    INTEGER DEFAULT 0,
     deletions    INTEGER DEFAULT 0,
     edit_canonical BOOLEAN DEFAULT TRUE
   )`,

  // The local machine (is_local) and every mirror machine whose machine.json
  // is valid, refreshed each pass. A machine whose discovery failed this pass
  // keeps its row, like its files.
  `CREATE TABLE IF NOT EXISTS machines (
     id       VARCHAR PRIMARY KEY,
     name     VARCHAR,
     is_local BOOLEAN DEFAULT FALSE
   )`,

  // A (file, session) pair whose rows were left out of `events` because the
  // same session is indexed from a higher-priority machine's file. Lets the
  // loser reload when the winner's file goes away.
  `CREATE TABLE IF NOT EXISTS shadowed_sessions (
     file_path  VARCHAR NOT NULL,
     session_id VARCHAR NOT NULL
   )`,

  `CREATE INDEX IF NOT EXISTS idx_events_session ON events (session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_events_cwd ON events (cwd)`,
  `CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts)`,
  `CREATE INDEX IF NOT EXISTS idx_file_edits_session ON file_edits (session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_compactions_session ON compactions (session_id)`,
];
