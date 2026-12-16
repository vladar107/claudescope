// Bump this when derived values change without a DDL change so existing indexes rebuild.
export const SCHEMA_VERSION = 38;

export const SCHEMA_DDL: readonly string[] = [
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

  `CREATE TABLE IF NOT EXISTS machines (
     id       VARCHAR PRIMARY KEY,
     name     VARCHAR,
     is_local BOOLEAN DEFAULT FALSE
   )`,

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
