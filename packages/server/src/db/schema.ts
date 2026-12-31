import { EVENTS_DDL } from './event-columns.js';

// Bump this when derived values change for every agent without a DDL change, so that every file is read again.
// A change to one agent's values bumps that connector's indexRevision instead.
export const SCHEMA_VERSION = 42;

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

  EVENTS_DDL,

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

// How far a transcript is indexed, so that the next load reads only what was added. Kept out of SCHEMA_DDL:
// a change there makes the indexer read every transcript again.
export const READ_POSITIONS_DDL = `CREATE TABLE IF NOT EXISTS read_positions (
     file_path    VARCHAR PRIMARY KEY,
     -- Of the files row the position belongs to, and how many events the file has. It counts only while
     -- they match: an older version of the app changes them and does not know this table.
     mtime_ms     BIGINT NOT NULL,
     size_bytes   BIGINT NOT NULL,
     event_count  BIGINT NOT NULL,
     -- Every line before this byte is indexed, and this is the checksum of those bytes.
     offset_bytes BIGINT NOT NULL,
     checksum     BIGINT NOT NULL,
     -- Hash of the rates the rows are priced with.
     pricing      VARCHAR NOT NULL
   )`;

// Also outside SCHEMA_DDL. Neither table holds a secret, only its kind and a masked form.
export const SECRETS_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS secret_findings (
     file_path    VARCHAR NOT NULL,
     session_id   VARCHAR NOT NULL,
     uuid         VARCHAR,
     ts           TIMESTAMP,
     forked_from_session_id VARCHAR,
     kind         VARCHAR NOT NULL,
     place        VARCHAR NOT NULL,
     masked       VARCHAR NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS secret_scans (
     file_path    VARCHAR PRIMARY KEY,
     -- Of the files row that was scanned. The scan counts only while they match, as for read_positions.
     mtime_ms     BIGINT NOT NULL,
     size_bytes   BIGINT NOT NULL,
     event_count  BIGINT NOT NULL,
     revision     VARCHAR NOT NULL
   )`,
];
