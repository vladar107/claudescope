/**
 * The `AgentConnector` port — the seam that lets Claudescope ingest transcripts
 * from different coding agents (Claude Code, Codex, …) without the indexer
 * knowing any agent's wire format.
 *
 * Design: connectors normalize by **SQL projection**, not by streaming TS
 * objects. For a JSONL-native agent, the connector hands back a `SELECT` that
 * reads its raw file (its own `read_ndjson` column map) and projects rows into
 * the canonical `events` column contract below. The indexer wraps that with the
 * central cost expression and the shared derived-table / FTS rebuild. DuckDB
 * keeps doing the heavy lifting natively, so adding an agent does not move the
 * hot path into the TS layer.
 */

import type {
  HarnessConfigTarget,
  InstalledHook,
  InstalledMcpServer,
  InstalledPlugin,
  MemorySource,
  SkillOrigin,
  SkillPlugin,
} from '@claudescope/shared';
import type { SessionData } from '../data/session-loader.js';

/** A non-spawn tool call that talks to another agent, in canonical terms. */
export interface InterAgentCall {
  kind: 'message' | 'wait' | 'stop';
  /** The agent it addresses, as the format names it (id, name or path); absent when none. */
  target?: string;
  text?: string;
}

/** A user-row text that reports on a subagent (its hand-back or a status notice). */
export interface InterAgentNotice {
  kind: 'result' | 'notification';
  /** The subagent the notice is about, as the format names it. */
  from: string;
  text?: string;
  status?: string;
}

/**
 * Format-specific recognizers for messages between agents that the canonical
 * `Task` spawn does not cover. Only connectors declared `mid-run` in
 * `MID_RUN_MESSAGE_SIGNAL` (read via `agentMessageSignal()`) implement it. All
 * hooks are pure and must return null / false for anything they do not
 * positively recognise.
 */
export interface InterAgentSignals {
  /** Maps a tool call (never a spawn) to a message / wait / stop edge. */
  fromToolCall?(name: string, input: unknown): InterAgentCall | null;
  /** Maps one user-row text block to a hand-back or status notice. */
  fromUserText?(text: string): InterAgentNotice | null;
  /**
   * True when a spawn call's result only acknowledges a launch (the agent
   * keeps running), so it is not the subagent's report.
   */
  isAsyncLaunch?(input: unknown, resultText: string): boolean;
}

/**
 * One directory tree a connector reads transcripts from. `name` is a stable,
 * short identifier for the root within its connector (it names the root's
 * directory in a sync mirror), `path` its absolute location.
 */
export interface SourceRoot {
  name: string;
  path: string;
}

/**
 * What a sync upload carries for a connector's transcripts, so a mirror root
 * indexes exactly like the native one. Paths are absolute and lie under
 * `root.path`; the uploader stores each at its path relative to the root.
 * Implemented by every connector `supportsSync` names (the rule test walks the
 * registry), and by no other.
 */
export interface SyncFiles {
  /**
   * The files this connector reads, besides the transcript itself, when it
   * indexes or loads `filePath` (a discovered transcript under `root`). They
   * belong to that transcript's session alone and are uploaded unchanged.
   * Only existing regular files whose real path stays inside the session's own
   * dir are returned.
   */
  companions(filePath: string, root: SourceRoot): string[];
  /**
   * The existing files under `root` that hold entries of every session (a
   * cross-project index). They are never uploaded as they are, only through
   * {@link filterShared}.
   */
  sharedFiles(root: SourceRoot): string[];
  /**
   * `content` of the shared file `sharedPath` reduced to the entries of the
   * `selected` transcripts (discovered paths under `root`). Must never emit an
   * entry of an unselected session: an entry it can't attribute, or can't
   * parse, is dropped.
   */
  filterShared(sharedPath: string, content: string, selected: readonly string[], root: SourceRoot): string;
}

/** A discovered source file with the stats used for incremental change detection. */
export interface DiscoveredFile {
  path: string;
  mtimeMs: number;
  size: number;
}

/**
 * The canonical inner-column contract lives in `connectors/canonical.ts` as
 * {@link CANONICAL_COLUMNS} — a name→DuckDB-type map that GENERATES the row type,
 * the `read_ndjson` column map, and the projection's SELECT list.
 *
 * Cost is not part of it: it is derived centrally from the token columns.
 */

/**
 * Optional auxiliary projections. Each value is a `SELECT` body the indexer
 * stages and inserts into the matching table:
 *   - `titles` → `(session_id, title)` (session-keyed, INSERT OR REPLACE)
 *   - `prLinks` → `(session_id, pr_number, pr_repository, pr_url)` (same)
 *   - `compactions` → `(file_path, session_id, uuid, ts, is_sidechain, trigger,
 *     pre_tokens, post_tokens)` — one row per context compaction in the file;
 *     file-keyed (rows of the reloaded file are replaced). Cache-backed
 *     connectors get it from `canonical.ts:compactionsProjectionSql`.
 * Agents without these simply omit them.
 */
export interface AuxProjections {
  titles?: string;
  prLinks?: string;
  compactions?: string;
}

/** A source of agent transcripts. One implementation per supported agent. */
export interface AgentConnector {
  /** Stable id, e.g. `'claude-code'`. */
  id: string;

  /** Human-friendly agent name, e.g. `'Claude Code'`. */
  label: string;

  /** Read-only source directory this connector reads from, for display and detection. */
  sourceDir: string;

  /**
   * The connector's local transcript roots, resolved per call so a settings
   * change applies live. Names are unique per connector and never change.
   */
  roots(): SourceRoot[];

  /**
   * Locate every transcript file under `root` (one of {@link roots}), with
   * mtime/size for change detection. Walks only that root, and resolves any
   * cross-file context (subagent linkage, side files) within it.
   */
  discover(root: SourceRoot): DiscoveredFile[];

  /**
   * Optional pre-pass run before {@link eventsProjectionSql}, for formats that
   * can't be projected per-row by DuckDB. The connector normalizes the raw file
   * in TS (e.g. correlating data spread across record types) and writes a
   * canonical NDJSON the projection then reads. Flat formats (Claude) omit this.
   */
  prepare?(filePath: string): Promise<void>;

  /**
   * A `SELECT` projecting the (possibly {@link prepare}d) file into the canonical
   * event columns (see `CANONICAL_COLUMNS` in `canonical.ts`). Executed in DuckDB.
   */
  eventsProjectionSql(filePath: string): string;

  /** Optional session-keyed aux projections (titles, PR links). */
  auxProjections(filePath: string): AuxProjections;

  /**
   * Optional: this agent's cleaned first-user-message candidate for the fallback
   * session title, as a SQL expression over the two given column expressions —
   * `sourceExpr` yields the left-trimmed message text, `textExpr` the raw one.
   * Agents that inject a bootstrap preamble (instructions, environment context)
   * into the first user turn strip it here, so the derived title is the user's
   * actual prompt; a candidate that comes back empty is skipped and the next
   * message is considered. Connectors whose first user message is already the
   * prompt omit this and get the raw text.
   */
  fallbackTitleCandidateSql?(sourceExpr: string, textExpr: string): string;

  /**
   * Read a single session's files (already resolved from the `files` table) and
   * normalize them into the domain `SessionData` consumed by the thread
   * assembler. `paths` are all files recorded for the session.
   * `resolveImages: false` skips reading image bytes off disk (default true);
   * connectors that never resolve images ignore it.
   */
  loadSession(
    sessionId: string,
    paths: string[],
    opts?: { resolveImages?: boolean },
  ): Promise<SessionData>;

  /**
   * Optional: live-stat ONE of this connector's discovered files — the same
   * change signal as {@link discover}, but targeted. Used by the session
   * fingerprint route to detect growth between reindex passes. Absent → the
   * caller `fs.stat`s the path directly, which is correct for every file-backed
   * connector; opencode overrides it because its paths are synthetic
   * `<dbPath>#<sessionId>` keys. Return `null` when the file/session is gone;
   * throwing is treated the same (the file is skipped).
   */
  statFile?(path: string): Pick<DiscoveredFile, 'mtimeMs' | 'size'> | null;

  /**
   * Optional: the agent's global, cross-project memory — user-authored
   * instruction file(s) and/or agent-distilled global memory. Read live (NOT
   * indexed). Returns `[]` when the agent has none.
   *
   * INVARIANT: read only from the agent's own home dir (e.g. `~/.claude`,
   * `~/.codex`, `~/.junie`) — never from the user's project directories.
   */
  globalMemory?(): MemorySource[];

  /**
   * Optional: every agent-authored per-project memory directory this connector
   * owns, each tagged with the encoded-cwd `slug` that names it. Read live (NOT
   * indexed); returns `[]` when there are none.
   *
   * The connector does NOT attribute facts to Claudescope projects — it just
   * enumerates its memory dirs. The route attributes the WHOLE dir to the
   * project that owns it (via the dir `slug`), falling back to the majority
   * `originSessionId` project among its facts only when the slug matches no
   * indexed project, because a single memory dir is keyed by the git repo root
   * and so may hold facts learned across several worktrees/cwds/submodules.
   *
   * INVARIANT: read only from the agent's own home dir — never from the user's
   * project directories. (This is why Junie's repo-local `.junie/memory/` is out
   * of scope: surfacing it would require reading arbitrary project dirs.)
   */
  projectMemory?(): AgentMemoryDir[];

  /**
   * Optional: the encoded-cwd directory name this connector uses to name a
   * per-project memory dir (the `slug` of {@link AgentMemoryDir}). Implemented
   * alongside {@link projectMemory} so the route can map a project cwd back to
   * its memory dir — the attribution fallback for facts whose origin session is
   * unknown. Each agent encodes a cwd its own way, so a slug only means
   * something to the connector that produced it.
   */
  projectMemorySlug?(cwd: string): string;

  /**
   * Optional: every skill (`SKILL.md`) this agent can load, read live (NOT
   * indexed) from the dirs it scans. Returns `[]` when there are none; a
   * connector without this hook keeps no skills store at all.
   *
   * INVARIANT: read only from agent home dirs — the agent's own, the shared
   * `~/.agents/skills`, another agent's user skills dir when this agent reads
   * it too (opencode reads `~/.claude/skills`), and plugin install paths
   * recorded in the agent's own manifest — never from the user's project
   * directories (so project-scoped skills are out of scope by design). Only
   * entries of the agent's OWN store (origin other than `shared`) count as
   * evidence that the agent is installed.
   */
  skills?(): SkillEntry[];

  /**
   * Optional: every custom subagent definition this agent can spawn, read live
   * (NOT indexed) from its home dir and its installed plugins. Returns `[]`
   * when none are defined; a connector without this hook has no user-level
   * subagent definitions (or no documented format for them).
   *
   * INVARIANTS: as {@link skills} — agent home dirs only, never project dirs,
   * and only entries of the agent's OWN store (origin other than `shared`)
   * count as evidence that the agent is installed. Definitions the format marks
   * as primary-only or disabled are left out: they cannot be spawned.
   */
  subagents?(): SubagentEntry[];

  /**
   * Optional: the MCP servers this agent is configured with, read live (NOT
   * indexed) from its global config and its installed plugins. `[]` when none
   * are configured; a connector without this hook has no MCP concept.
   *
   * INVARIANTS: read only from the agent's home dir (as {@link skills}), and
   * redact at the source — build entries with `connectors/extensions/mcp.ts`
   * so no env/header value or credential-looking token ever leaves the
   * connector. Paths are absolute; the data layer contracts them.
   */
  mcpServers?(): McpServerEntry[];

  /**
   * Optional: a SQL expression over a failed result's text (`events.
   * tool_error_text`) that names why the harness or the user REFUSED the call
   * (`user`, `permission rule`, `auto mode classifier: <reason>`, …), and is
   * NULL for any other failure. Present exactly for the connectors
   * `REFUSAL_SIGNAL` names. Match only the format's own fixed texts,
   * prefix-anchored, so an ordinary failure that quotes one never counts.
   */
  refusalKindSql?(textExpr: string): string;

  /**
   * Optional: the prefix every `events.tool_names` entry of a call to `server`
   * starts with, so calls can be counted per configured server. Present
   * exactly for the connectors `MCP_INVOCATION_SIGNAL` names. Callers match
   * the longest prefix, since one server's prefix can start another's.
   */
  mcpToolPrefix?(server: McpServerEntry): string;

  /**
   * The files a sync upload carries with this agent's transcripts (see
   * {@link SyncFiles}). Present exactly for the connectors `supportsSync`
   * names.
   */
  sync?: SyncFiles;

  /** Optional: recognizers for mid-run messages between agents (see {@link InterAgentSignals}). */
  interAgentSignals?: InterAgentSignals;

  /** Optional: configured lifecycle hooks; same contract as {@link mcpServers}. */
  hooks?(): HookEntry[];

  /** Optional: installed plugins; same contract as {@link mcpServers}. */
  plugins?(): PluginEntry[];

  /**
   * The agent's own configuration files an insight can point at: instructions,
   * permission settings, hooks, and the skills/subagents/MCP locations. Built
   * with `connectors/harness-config.ts`; global paths resolve from the agent's
   * home per call (so overrides apply), project paths are repo-relative. Lists
   * only documented locations; a kind the agent has no file for is left out.
   */
  harnessConfig(): HarnessConfigTarget[];

  /**
   * Optional: how to reopen this session in the agent's own CLI. Returns the
   * argv to exec (the server wraps it with `cd <cwd> && …`), or null when the
   * agent has no resume command. `sessionId` is the indexed session id, which
   * for every current connector is already the native id the CLI expects.
   */
  resumeSpec?(sessionId: string): ResumeSpec | null;
}

/**
 * The command(s) to reopen a session in an agent's CLI, as structured argv so
 * the copy-paste string and the macOS launcher script are both derived from the
 * same tokens (quoted once, in `connectors/resume.ts`).
 */
export interface ResumeSpec {
  /** argv that appends to the original session, e.g. `['claude','--resume',id]`. */
  resumeArgv: string[];
  /** argv that forks into a new session; omit when the agent has no CLI fork. */
  forkArgv?: string[];
}

/**
 * One installed skill as a connector lists it. Paths are absolute here — the
 * data layer contracts the home dir for display and dedupes installs across
 * agents by `realPath`.
 */
export interface SkillEntry {
  /** The name the agent invokes it by (plugin skills: `plugin:skill`). */
  name: string;
  /**
   * The skill's directory (or single-file) name. A read-based load names the
   * skill by this, not by its frontmatter `name`, so usage joins on both.
   */
  dirName: string;
  description?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  /** Absolute path of the skill dir (or file) as the agent sees it. */
  path: string;
  /** Absolute resolved path; equals `path` when no symlink is involved. */
  realPath: string;
  updatedAt: string;
}

/**
 * One subagent definition as a connector lists it. Like {@link SkillEntry},
 * paths are absolute; the data layer contracts the home dir for display and
 * dedupes definitions across agents by `realPath`.
 */
export interface SubagentEntry {
  /** The name a spawn records it under (Claude Code plugin agents: `plugin:agent`). */
  name: string;
  /**
   * Other names a spawn may record for the same definition — the file stem,
   * or a plugin agent's unprefixed name — joined for usage alongside `name`
   * in case the agent invokes it by one of those instead. Empty when none
   * differ from `name`.
   */
  aliases: string[];
  description?: string;
  model?: string;
  origin: SkillOrigin;
  plugin?: SkillPlugin;
  /** Absolute path of the definition file as the agent sees it. */
  path: string;
  /** Absolute resolved path; equals `path` when no symlink is involved. */
  realPath: string;
  updatedAt: string;
}

/**
 * Extension entries as a connector lists them: the API shapes, but with
 * absolute `sourcePath`/`project` — the data layer contracts the home dir.
 * Values are already redacted (see `connectors/extensions/`).
 */
export type McpServerEntry = InstalledMcpServer;
export type HookEntry = InstalledHook;
export type PluginEntry = InstalledPlugin;

/**
 * One agent-authored per-project memory directory: the facts it holds and the
 * encoded-cwd `slug` that names it (e.g. Claude's `~/.claude/projects/<slug>/`).
 * The slug is how the route attributes the whole dir to a project;
 * `originSessionId` is only the fallback when the slug itself matches no
 * indexed project.
 */
export interface AgentMemoryDir {
  slug: string;
  facts: MemorySource[];
}
