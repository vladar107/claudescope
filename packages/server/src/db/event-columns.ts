// One declaration of the events table: a new column is a line in the DDL and a field on EventRow.
// This file imports nothing: db/ and connectors/ both load it, and either edge back would be a cycle.
export const EVENTS_DDL = `CREATE TABLE IF NOT EXISTS events (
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
   )`;

// Optional fields are the ones a connector may leave out; the index then stores the column's DDL default.
export interface EventRow {
  file_path: string;
  session_id: string;
  uuid: string;
  parent_uuid: string | null;
  role: string;
  type: string;
  ts: string;
  cwd: string;
  git_branch?: string | null;
  model: string | null;
  provider?: string | null;
  pricing_model?: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens?: number;
  service_tier?: string | null;
  speed?: string | null;
  is_sidechain: boolean;
  usage_only?: boolean;
  tool_use_count: number;
  tool_names: string;
  text_content: string;
  message_id?: string | null;
  forked_from_session_id?: string | null;
  // Required so that each connector says whether its format has an error signal: null, never a made-up 0.
  tool_error_count: number | null;
  tool_error_text: string | null;
  skill_names?: string;
  subagent_names?: string;
  entrypoint?: string | null;
  nested_tool_names?: string;
}

export interface EventColumn {
  name: string;
  type: string;
  defaultSql: string | null;
}

export const EVENT_COLUMNS: readonly EventColumn[] = EVENTS_DDL.split('\n')
  .slice(1, -1)
  .filter((line) => !line.trimStart().startsWith('--'))
  .map((line) => {
    const m = /^\s*(\w+)\s+(\w+)(?: NOT NULL)?(?: DEFAULT (.+?))?,?$/.exec(line);
    if (!m) throw new Error(`unreadable events column: ${line}`);
    return { name: m[1]!, type: m[2]!, defaultSql: m[3] ?? null };
  });

const COMPUTED_AT_LOAD = new Set(['cost_usd', 'usage_canonical', 'doc_id']);

export const PROJECTED_COLUMNS: readonly EventColumn[] = EVENT_COLUMNS.filter((c) => !COMPUTED_AT_LOAD.has(c.name));
