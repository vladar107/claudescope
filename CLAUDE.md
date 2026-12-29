# Claudescope — agent guide

A local, **read-only**, **multi-agent** viewer to browse, read, search, and
analyze AI coding-agent transcripts in one place — [Claude Code](https://claude.com/claude-code) (`~/.claude/projects/**/*.jsonl`),
[OpenAI Codex](https://openai.com/codex)
(`~/.codex/sessions/**/rollout-*.jsonl`),
[JetBrains Junie](https://www.jetbrains.com/junie/)
(`~/.junie/sessions/session-*/events.jsonl`), [pi](https://pi.dev)
(`~/.pi/agent/sessions/**/*.jsonl`), [opencode](https://opencode.ai)
(`~/.local/share/opencode/opencode.db`, SQLite),
[GitHub Copilot CLI](https://github.com/features/copilot)
(`~/.copilot/session-state/**/events.jsonl`), and
[Google Antigravity](https://antigravity.google)
(`~/.gemini/antigravity-cli/**/transcript_full.jsonl`, plus the desktop app dir
`~/.gemini/antigravity/`), [xAI Grok CLI](https://x.ai)
(`~/.grok/sessions/**/chat_history.jsonl`), and
[FreeHand](https://github.com/microsoft/FreeHand)
(`~/.freehand/sessions/*/log/journal.jsonl`). Sessions are merged by working
directory into one project per `cwd`, each session tagged with its agent.
Distributed as a single npm CLI (`@vladar107/claudescope`). This file is the
source of truth for both humans and agents working in this repo; `AGENTS.md`
points here.

## Architecture

npm-workspaces monorepo (`packages/*`):

| Package           | Role                                                                   |
| ----------------- | ---------------------------------------------------------------------- |
| `packages/shared` | TypeScript types — the API + data contract shared by server and web.   |
| `packages/server` | Fastify API + DuckDB index (`@duckdb/node-api`); serves the built UI.  |
| `packages/web`    | Vite + React UI (react-markdown, Shiki, Recharts).                     |

- The server serves **both** the API and the built SPA on **one port** (`4317`).
- DuckDB reads the JSONL natively (`read_ndjson`) for indexing, full-text search,
  and analytics. A TS parser assembles the threaded view for a single session.
- **Agent connectors** (`packages/server/src/connectors/`) abstract each source.
  Claude Code projects per-row; Codex spreads a session across record types, so
  its connector normalizes a rollout to canonical NDJSON first (`codex/normalize.ts`).
  Adding an agent = adding a connector; the index/search/cost paths stay shared.
- `packages/server/src/data/` and `packages/shared/src/api/` are grouped by
  domain (agents, indexing, sessions, projects, analytics, insights, extensions,
  memory, live, pricing), and no two domains import values from each other.
  Import the file itself: a barrel would pull DuckDB into `cli.js`.
- The DuckDB index is a **derived cache** — fully rebuildable from the JSONL. If
  it's corrupt the app discards and rebuilds it.
- **One DuckDB connection is shared by the indexer AND every HTTP route**
  (`getConnection()` is a singleton). So indexer work must **never** open an
  explicit transaction: a `BEGIN` there encloses whatever queries the routes
  issue concurrently and aborts them along with a failed load. `loadFile`
  therefore gets its atomicity by staging instead (see Gotchas).
  The one exception is `getLoaderConnection()`: it only reads, a transcript or the
  text to search, and writes to the in-memory `stage` database, so a large file
  does not make the routes wait.
  Index tables are written on the shared connection alone.

## Runtime state — critical

- **NEVER write to any agent source** (`~/.claude`, `~/.codex`, `~/.junie`,
  `~/.pi`, `~/.copilot`, `~/.gemini`, `~/.grok`, `~/.freehand`, opencode's `opencode.db`,
  `~/.config/opencode`, the shared `~/.agents/skills`). They are read-only
  data sources — and that includes reading agent memory and skills live from
  those home dirs.
- All app-owned state lives in **`~/.claudescope/`** (override: `CLAUDESCOPE_HOME`):
  the DuckDB index, a user-editable `pricing.json` (seeded from a shipped
  default; `loadPricing` falls back to the default if the copy is missing),
  `pricing.fetched.json` (runtime-fetched rates snapshot, auto-refreshed daily
  from LiteLLM, or manually via `claudescope pricing update`), `settings.json`
  (written by the web UI's Settings page; **env vars always win** over saved
  values — resolution is env > file > default, per call via `settings.ts`
  getters, so source dirs and the reindex interval apply live without a
  restart), the daemon PID file, and logs. State lives outside the package dir
  so global installs survive upgrades — do not move it back into the package.
- App-owned state is created **owner-only** — always via `ensureStateDir()` from
  `config.ts`, never a bare `mkdirSync`. Every file writer passes
  `STATE_FILE_MODE`, and the server sets `umask 0077` at boot for the files
  DuckDB creates itself.
- DuckDB downloads the `json`/`fts` extensions itself (~31 MB, first run and
  after every DuckDB bump), so `openAndPrepare` points `extension_directory` at
  `DUCKDB_EXTENSION_DIR` (`~/.claudescope/duckdb-extensions`) — never the default
  `~/.duckdb`, which would write outside the state dir. Tests pin it to the
  machine's shared cache via `vitest.config.ts`. Only the default dir gets the
  owner-only mode; an override is created but never chmod'ed (a shared cache's
  mode is not ours to change).
- **A lock conflict or an extension-install failure must never discard the
  index** — only evidence of corruption may (`isNonCorruptionOpenError` in
  `db/duckdb.ts`). A second process opening the same DB is normal, and deleting
  it there wipes the live daemon's index.
- The normalize cache (`cache/<agent>/*.ndjson`, written by `prepare()`) holds
  transcript text **verbatim**, so it is pruned every pass once its source file is
  gone — `ndjsonCache` owns the layout and `pruneNdjsonCaches` the sweep. A
  connector whose `discover()` threw is excluded, exactly as its indexed sessions
  are: the absence is transient, not a deletion.
- The web Settings page's Start/Stop/Restart control the **indexer** (the
  reindex poller — `indexer-lifecycle.ts`), never the HTTP process; stopping
  the server stays terminal-only (`claudescope stop`). The pause flag is
  runtime-only (not persisted).

## Commands

```bash
npm install         # install workspace deps
npm run dev         # server (watch) on :4317 + Vite dev server on :5317 (HMR)
npm start           # build (first run) + serve in the foreground
npm run build       # production build (shared → web → server)
npm test            # Vitest (run once)   |  npm run test:watch
npm run typecheck   # tsc -b across all packages
npm run bundle      # assemble the single publishable package into dist/
```

The shipped CLI (after install) is `claudescope {start|stop|status|restart|logs|open|update|pricing update}`,
plus read-only query subcommands (`search|sessions|session|projects|analytics|digest|resolve|live`, `--json` for scripts;
`live` never starts the daemon)
and `claudescope mcp` — a stdio MCP server that proxies the daemon (agents query their own history).

## Distribution model

`npm run bundle` (`scripts/bundle.mjs`) produces the published artifact in
`dist/`: esbuild bundles the server + CLI (shared lib inlined) into minified,
source-map-free entries plus code-split chunks; the web build, a default
`pricing.json`, and `README.md` are copied alongside; a self-contained
`package.json` is generated whose only runtime dependency is the native
`@duckdb/node-api`. The **version is injected at
bundle time** via esbuild `define` (`__CLAUDESCOPE_VERSION__`) — never hardcode
it. Publish metadata (keywords, repo, etc.) is sourced from the **root**
`package.json`; edit it there, not in `bundle.mjs`. **The CLI must stay
light:** every herdr/Raycast query is a fresh Node start, so `cli.ts` imports
the connectors, MCP server, and other heavy modules lazily (`await import`),
and the bundle fails if `cli.js` statically reaches DuckDB or the MCP SDK.
Chunks stay beside `cli.js`/`server.js` (no subfolder): modules resolve
sibling files from their own `import.meta.url`.

**Other channels wrap this npm package** — no separate artifacts. **Homebrew**
(formula in the separate `vladar107/homebrew-tap` repo) and a **Nix flake**
(`flake.nix` at the repo root, builds from source via `buildNpmPackage`) both
install `@vladar107/claudescope` under the hood and let npm/Nix resolve the native
`@duckdb/node-api` binary. `release.yml` runs as independent jobs (validate →
create release → npm ∥ nix, then brew after npm): it bumps the Homebrew formula
(needs the `HOMEBREW_TAP_TOKEN` secret) and verifies the flake builds. A failure
in one channel doesn't block the others. The flake feeds `fetch-npm-deps` a
version-neutralized `package-lock.json` (`depsLock` in `flake.nix`), so its
dependency hash is version-independent: releases need no Nix and no hash step, and
the hash only changes when dependencies actually change (caught by the CI `nix`
job).
The CLI `update` command (`cli.ts`) detects the install method and defers to
`brew`/`nix` instead of `npm install -g` for those installs. See `CONTRIBUTING.md`.

## Conventions

- **Code style:** match the surrounding code — TypeScript, ESM, existing naming
  conventions.
- **Comments:** keep them short and use them only to explain why a non-obvious
  constraint matters.
- **Don't touch unrelated code.** No drive-by refactors or "improvements."
- **Tests:** run `npm test` and `npm run typecheck` after changes. Add tests only
  when the logic warrants it (the integration suite builds a real DuckDB index
  from synthetic fixtures in a temp dir — never touches any real agent source).
  `test/sandbox-env.ts` (vitest `setupFiles`) points every agent source and
  `CLAUDESCOPE_HOME` into a throwaway home before each test file; a test sets
  only the env its fixtures use, never an empty placeholder per agent.
  **Keep tests focused on the weird stuff** — the hard, bug-prone domain edges,
  not happy-path glue: malformed/truncated JSONL, subagent correlation, cost
  dedup-by-`message.id`, stale-cache / index-corruption recovery, pricing refresh
  and fallback, connector normalization quirks. Don't pad coverage with trivial
  cases that can't realistically fail.
- **Fitness functions:** some tests encode a *rule* rather than an instance —
  `architecture-rules.test.ts` (no agent ids under `data/`/`routes/`),
  `connector-error-signal.test.ts` (declared vs emitted error signal per
  connector), `analytics-tool-counts.integration.test.ts` (every route counts
  tool calls the same way), `machine-filter.integration.test.ts` (every
  `/api/analytics*` route honours `machine`), `duckdb-open.test.ts` (open-failure
  classification), the finalize-recovery and shutdown tests. When a review
  finds a *class* of bug, land the rule test with the fix and extend these
  when adding a connector or route.
- **Commits:** [Conventional Commits](https://www.conventionalcommits.org)
  (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`). **Do not add AI
  co-author / "Generated with" trailers** — keep history clean and human-authored.
- **Branches:** use conventional purpose prefixes (`feat/`, `fix/`, `chore/`,
  etc.); never use generic agent-identity prefixes such as `agent/`.
- **Linear history:** rebase onto `main`; no merge commits. PRs land via
  fast-forward / rebase / squash.
- **Plans:** when an agent does non-trivial work, **save the plan directly into
  the repo** as `docs/plans/NNNN-kebab-title.md` (next sequential number) from
  [`TEMPLATE.md`](./docs/plans/TEMPLATE.md), set its `Status`, add a row to the
  index table, and link it in the PR. If you planned via `/plan` (plan mode), the
  plan was written to **ephemeral** storage outside the repo (e.g.
  `~/.claude/plans/<name>.md`) — check there and copy it in, otherwise it's lost.
  See `docs/plans/README.md`.
- **Project board:** finalising work includes updating its item on the
  private Claudescope project (`gh project item-list 2 --owner vladar107`): set
  `Status` to `Done` and rewrite the body as a shipped summary (PRs, release
  version, plan file, a checklist of what landed, what was dropped and why).
  Work left undone gets its own `Todo` item, not an open box on a `Done` one.

## Gotchas

- **Thinking blocks render empty** — Claude Code stores only a signature (and
  Codex only encrypted reasoning), not the plaintext. Expected, not a bug.
  **pi, Antigravity, and Grok are the exceptions**: pi and Antigravity store
  plaintext thinking (pi also keeps an opaque `thinkingSignature`), and Grok
  stores plaintext reasoning *summaries* next to its encrypted content, so
  their reasoning renders in full.
- **Codex sessions have no stored title** — the session title falls back to the
  first user message (see `data/indexing/fallback-titles.ts`). Same for **pi**.
- **Codex subagents & apply_patch** — subagent rollouts are separate files whose
  `session_meta` carries `thread_source: "subagent"` + the parent thread id; they
  re-key under their ROOT thread (`is_sidechain`) and nest via a canonical `Task`
  synthesized from the parent's `spawn_agent` call. Legacy output links by
  `agent_id`; current output links `task_name` to the child's
  `thread_spawn.agent_path`, retaining the exact spawning call id. Prefer that
  readable task name over the possibly opaque prompt for the `Task` label.
  `function_call_output` / `custom_tool_call_output` may carry either one string
  or an ordered text-item array; decode the latter before envelope/error parsing
  and keep unknown structured items visible. Direct `apply_patch` calls arrive as
  `custom_tool_call` records (NOT `function_call`); current Codex may instead
  wrap one static `tools.apply_patch` call in the JavaScript `exec` custom tool.
  Both forms parse V4A envelopes and fan out to canonical `Write`/`MultiEdit`
  per file. Dynamic/ambiguous wrappers stay raw, and rejected or unconfirmed
  patches demote back to raw calls so Files changed never reports edits that did
  not happen.
- **Codex forks** — a `codex fork` rollout replays the parent's records under
  new timestamps with no boundary marker. Turn ids are copied verbatim and are
  UUIDv7 like the thread id, so records before the first turn id newer than the
  fork's own thread id are copies (`copiedPrefixLength`): they get
  `forked_from_session_id`. Usage rows get a `message_id` of turn id + running
  total. Never tell copies from originals by timestamp. Forks without UUIDv7
  turn ids stay unmarked. `file_edits` still elects Codex copies by call id.
- **Claude Code subagent correlation** — prefer direct connector linkage when
  available, then metadata-backed description/type matching. If sibling metadata
  is absent or drifted, the shared parser may fall back to an exact full match
  between the spawning `Agent`/`Task.prompt` and the child's first user prompt.
  Empty or ambiguous matches stay detached; there is no fuzzy prompt matching.
- **Nested subagents (a subagent spawning a subagent)** — the grandchild is a
  SIBLING file in the same `subagents/` dir, not nested a level deeper; its
  meta carries `toolUseId` (the `Agent` call inside its parent's transcript)
  and `parentAgentId`. `SubagentRun`s stay a flat list with a `parentAgentId`
  pointer, not a tree; spawn points are collected from every run's thread
  (plus the main thread), so a call living inside a run can still be matched.
  Description/prompt matching is scoped to the named parent's own spawns, or —
  without a parent — to the main thread only, never another run, so a
  same-named call elsewhere can't steal the match. A window carries a run's
  descendants along with it. pi (by path: a nested run sits under
  `run-N/session/<runId>/run-N/`) and Grok (by the `meta.json` chain) re-key
  every depth to the root session; a Grok link cycle leaves its members
  standalone.
- **pi connector** (`connectors/pi/`) — JSONL like Claude/Codex but `cwd` is on
  the `session` line and tool results are separate `toolResult` records, so a
  `prepare()` pass normalizes to canonical NDJSON (Codex pattern). `model` comes
  per-turn from the assistant message (the `model_change` records are ignored for
  attribution); the `uuid`/`parentUuid` chain is synthesized over message rows
  because pi's native chain threads through `model_change`/`thinking_level_change`
  records. pi has no home-dir memory, so the connector implements no memory.
  Subagent runs live at `<sessionBase>/<runId>/run-N/session.jsonl` (linkage:
  the `subagent` toolResult's `details.runId`); they re-key to the parent by
  path shape and nest via a canonical `Task` (management calls stay passthrough).
- **opencode connector** (`connectors/opencode/`) — the only **SQLite-backed**
  source: one `opencode.db` (`session`/`message`/`part`), read read-only via
  `node:sqlite` (built into Node 24 — no dep). Each session is a synthetic
  `DiscoveredFile` (`<dbPath>#<id>`); `prepare()` extracts it to canonical NDJSON
  (Codex pattern). File edits arrive via **`apply_patch`** (`state.metadata.files[]`
  per-file unified diffs) → mapped to canonical `Write`/`Edit`/`MultiEdit` so the
  Files-changed tab works; `read`→`Read`, `bash`→`Bash`, others passthrough; a
  pasted screenshot is a `file` part (data-URL) → `ImageBlock`. Reasoning is
  plaintext. Tokens are per-message (reasoning folded into output). `discover()`
  throws on a present-but-unreadable DB (the indexer isolates a throwing connector
  and preserves its sessions — it never wipes them). No memory. Task-spawned
  child sessions carry `session.parent_id` → re-keyed to the root ancestor
  (`is_sidechain`, cycle-guarded) and nested via the parent's `task` tool part
  (its `state.metadata.sessionId` names the child).
- **GitHub Copilot CLI connector** (`connectors/copilot/`) — event-sourced
  `~/.copilot/session-state/<uuid>/events.jsonl` (Junie/pi-shaped lines of
  `{type, data, id, timestamp, parentId}`); `prepare()` normalizes to canonical
  NDJSON. `cwd`/branch from `session.start`, model from `assistant.message`, title
  from the sibling `workspace.yaml` (`name`). **Tokens live ONLY in
  `session.shutdown`** (session-level; there is no per-message usage) → attached to
  the last assistant row, so a crashed/running session (no shutdown) costs zero.
  Reasoning is encrypted (`reasoningOpaque`) → empty thinking (Codex-style).
  `edit`/`create`→`Edit`/`Write` **only when the call succeeded** (a denied/failed
  edit passes through under its raw name, so it never reaches the Files-changed
  tab); `view`→`Read`, `bash`→`Bash`. Screenshots resolve from
  `session-state/<uuid>/files/<displayName>` (screenshot-saving must be on) → base64
  `ImageBlock`, else the inline `[📷 …]` marker remains. Global memory is
  `~/.copilot/copilot-instructions.md`; "session-level memory" is session-scoped
  (per-session `session.db` + `files/`), not cross-session, so no project memory.
  Subagents are INLINE in the parent's `events.jsonl`: inner events carry an
  event-level `agentId` (= the spawning `task` toolCallId) and are segmented into
  per-agent streams (`is_sidechain`), nested via a canonical `Task`; the
  `subagent.started` record supplies agent name/model.
- **Google Antigravity connector** (`connectors/antigravity/`) — an event stream
  but **with** assistant prose and plaintext thinking (unlike Junie). Read
  `~/.gemini/antigravity-cli/brain/**/transcript_full.jsonl` (also scans the
  desktop app dir `~/.gemini/antigravity/`); overrides `ANTIGRAVITY_CLI_DIR` /
  `ANTIGRAVITY_DIR`. `transcript_full.jsonl` is authoritative — **ignore the buggy
  `transcript.jsonl`**. `cwd` is resolved out-of-band from
  `~/.gemini/<surface>/history.jsonl` (fallback the `(unknown — Antigravity)`
  project bucket). Desktop tool results are typed records (`VIEW_FILE` /
  `LIST_DIRECTORY` / `CODE_ACTION`) correlated by order; the CLI answers every
  call with a positional `GENERIC` record instead (one per call, in order, after
  its `PLANNER_RESPONSE`), and a file with no typed record pairs every call that
  way. CLI `write_file`/`edit_file` map to `Write`/`Edit`/`MultiEdit` only when
  that result is `DONE` without `error` and its response got every result
  (a short response leaves positions ambiguous). Subagents are separate
  conversations re-parented under the root session (`is_sidechain`) and nested
  via a canonical `Task`: the CLI's spawn result names the child
  (`conversationId` → exact `toolUseId`); otherwise the child's step-0
  `SYSTEM_MESSAGE sender=<parent>` links it by exact prompt; the desktop
  `sender=` / "Conversation ID" zip runs only for desktop-shaped conversations,
  never in completion order. Usage is per response: each CLI
  `PLANNER_RESPONSE` carries `model` and its own `input_tokens` /
  `cache_read_tokens` (additive, not a subset) / `output_tokens`, so its row is
  prompt-sized; the compaction `CHECKPOINT`'s own call is not counted, and
  desktop transcripts may carry no tokens at all. An MCP call is
  `call_mcp_tool`, whose `ServerName` is `<plugin directory>_<server>` for a
  plugin's server, so the connector has its own `mcpToolPrefix`.
- **xAI Grok CLI connector** (`connectors/grok/`) — a session is a DIRECTORY
  (`~/.grok/sessions/<encoded-cwd>/<uuid>/`) spreading facts across three files:
  `chat_history.jsonl` is the message spine (OpenAI-Responses style; no
  timestamps/usage), `updates.jsonl` is a best-effort overlay carrying
  timestamps and the ONLY token usage (`turn_completed`, once per user turn —
  a missing/truncated updates file → summary-time timestamps and zero usage),
  and `summary.json` carries `cwd`/`generated_title`. `prepare()` normalizes to
  canonical NDJSON (pi pattern); discovery stats fold all three files so
  late-written usage/titles trigger re-index. Grok's `cachedReadTokens` is a
  SUBSET of `inputTokens` → split out at normalize time (`input − cachedRead`).
  Real user prompts carry `prompt_index` (text wrapped in `<user_query>`,
  stripped); user rows WITHOUT it are injected context (user_info/agents-md)
  and are skipped. `write`/`search_replace` map to canonical `Write`/`Edit` so
  the Files-changed tab works; images are inline data-URLs → `ImageBlock`.
  Subagents are SIBLING session dirs (child `summary.json` has
  `session_kind:"subagent"`, no parent pointer); the linkage lives only in the
  parent's `subagents/<child-id>/meta.json` — children re-key to the parent
  (`is_sidechain`) and nest via `spawn_subagent` → canonical `Task` (its
  `subagent_type` comes from meta, matched by the shared `description`).
  Experimental memory (`~/.grok/memory/`) is not surfaced (off by default).
  An MCP call is `use_tool` with `tool_name: "<server>__<tool>"`; its `{file}`
  form names no target, which then comes from the `rawOutput` in
  `updates.jsonl`, or the call stays raw.
- **FreeHand connector** (`connectors/freehand/`) — read from
  `log/journal.jsonl`, never `transcript.json` (the model rewrites that to trim
  its context). One assistant row per `model_call`: `reasoning` records arrive
  before it, reply text and tool calls after it, and an `assistant` record
  after the step already has content is an interrupted partial reply with no
  call of its own (a new usage-less row). `input_tokens` includes cached and
  cache-write tokens. A `purpose: "compaction"` call is a usage-only sidechain
  row, never the context. Tool calls pair by order with the next result of the
  same tool; refused calls journal no result and get none, and an interrupted
  call gets a plain (non-error) `[interrupted …]` result. An `interrupt`
  record also emits Claude Code's `[Request interrupted by user]` user row,
  so the shared interrupt count and live state read it.
  Compactions are `compaction` records plus `transcript_edit`s made
  `between turns` that shrank the context, never the model's mid-turn edits.
  A fork copies the parent's journal but not `log/outputs/`: rows carry a
  `message_id` from the record and copies a `forked_from_session_id`, and an output path resolves by its recorded
  session id under the root the session was discovered in, never the local
  sessions dir, so a mirror fork reads its mirror parent's outputs. No
  subagent linkage (`freehand -p` children record no parent). A legacy
  `apply_patch` call (V4A, parsed by the shared `connectors/v4a-patch.ts`)
  becomes canonical edits only when its `tool_result` neither says
  `ok: false` nor carries an `error`; a `tool_error`, an interrupt or no
  result keeps the raw call, so Files changed never lists a failed patch.
- **An upgrade updates the index in place.** When one connector's rows change,
  bump its `indexRevision`; bump `SCHEMA_VERSION` only when every agent's values
  change, and bump nothing extra for a DDL change (the DDL is in the signature).
  Outdated files have `files.indexed_at` NULL and keep serving their old rows
  until a pass loads them again, a slice at a time (`RELOAD_SLICE_MS`), so code
  that reads a new column must accept its DDL default. `migrateIndex` is the one
  place that may open a transaction: it runs before the connection is shared.
- **Skills are read live, never indexed, and usage is a declared signal.**
  `connectors/skill-md.ts` reads every `SKILL.md` dir a connector's `skills()`
  hook names, and `connectors/plugin-skills.ts` every skill an installed
  plugin ships (default `skills/`, the manifest `skills` paths, `commands/*.md`,
  a root `SKILL.md`) — agent home dirs and the shared `~/.agents/skills`. Skills,
  subagents, MCP config, hooks and plugins kept in a repository come through
  the `projectSkills` / `projectSubagents` / `projectMcpServers` /
  `projectHooks` / `projectPlugins` hooks, called only for the local-machine `project_cwd`s
  the index already knows (`data/projects/local.ts`) and only at the project
  root — never a directory walk, never a remote machine's project. Those paths
  are written by whoever wrote the repository: read an in-repo config only
  after `isReadableRepoConfig` (a committed link to a device or FIFO never
  returns from a sync read), read frontmatter only through `readHead` (hundreds
  of committed links can name one large file), and never recurse into a dir whose real path
  leaves the project, nor into one twice or above the scan (committed links
  can loop). A path that Antigravity's in-repo `.agents/plugins.json` or
  `skills.json` names must resolve inside the repository, checked by its text
  before any disk access, and the scan has fixed limits
  (`repoRegisteredDirs`). A pattern in `extensions/redact.ts` must stay linear: a quadratic
  one blocks the server on one long word. A project row appears only for a detected agent. A
  project skill's usage counts that project's sessions alone. Installs are
  deduped across agents by `realPath`, so a symlinked or shared dir shows once
  per agent with `visibleTo`. Invocation counts join `events.skill_names` by name (plugin
  skills are `plugin:skill`). `skillNamesCsv` recognises two deterministic
  shapes of a load: a canonical `Skill` call (Claude Code, Grok, opencode's
  `skill` tool, Junie's `toolType: Skill` block) or any call whose input
  names a `…/skills/<name>/SKILL.md` path (Codex, pi, Copilot, Antigravity
  load a skill by reading that file) — never map a file read to a `Skill`
  block. A connector must declare `skillInvocation`
  (`data/agents/capabilities.ts`); an unclassified format gets an absent
  `usage`, never 0. `connector-skill-signal.test.ts` walks the registry.
  A single skill whose path the second shape can't match (one that
  Antigravity's `skills.json` registers outside a `skills/` folder) carries
  `usageUnknown` and is left out of the "never used" count and insight.
- **Subagent definitions follow the skills rules.** Read live through the
  `subagents?()` and `projectSubagents?()` hooks (primary-only/disabled definitions and
  Claude Code user files without a frontmatter `name` are left out). Usage
  is `events.subagent_names` — one entry per canonical `Task`/`Agent` spawn's
  `subagent_type`, never deduped, and an untyped spawn records nothing (no
  invented `general-purpose`). Declared per connector in
  `subagentInvocation` (Junie has none; `connector-subagent-signal.test.ts`).
  Built-ins are never hardcoded — they land in "used but not defined". The
  usage join tries `name` then `aliases`, but an alias that is another
  definition's name or shared by two definitions counts for neither.
- **Extension config never leaves unredacted.** MCP servers, hooks, and
  plugins (`/api/extensions`) are read live from home-dir config, which
  routinely holds credentials. Entries are built only through
  `connectors/extensions/` (`mcpServersFrom`, the hook parsers,
  `readPluginBundle`): `env`/header values are reduced to key names, and
  command lines, args, and URLs go through `redact.ts`. Never copy a config
  field through unfiltered, and never log a parsed config or its parse error —
  `~/.claude.json` also holds OAuth data, so only its `mcpServers` subtrees are
  read. Grok loads that file too: its reader takes the top-level `mcpServers`
  alone, and only when `~/.grok` exists, or another agent's servers would make
  Grok look installed; `~/.cursor/mcp.json` follows the same rule. A Grok plugin
  goes by its manifest name, and is off until `[plugins] enabled` or Claude Code's
  `enabledPlugins` names it, except one from `[plugins] paths`
  (`grok/plugins.ts`); a repository's own list turns on only plugins kept in that
  repository. Of Grok's config layers the highest one with a list replaces that
  list (`grok/plugin-config.ts`), and of a plugin's manifests only the first that
  exists counts, its paths replacing the default folders
  (`grok/plugin-contents.ts`), unlike the shared `readPluginBundle`. A path in a
  repository's `[plugins] paths` that by its text is outside both the project
  and the home directory is never looked at. `extensions-secrets.test.ts` plants a secret in every source shape of
  every connector; extend its fixture table when adding a connector or source.
  A `null` list means the agent has no such concept (method absent) — Codex's
  `[hooks.state]` is trust state, not hooks.
- **Security checks are opt-in and send package identity only.** With
  `securityChecks` off (the default) no request is made. On, the refresh
  (`data/extensions/security/checks.ts`) sends OSV only the ecosystem, name and pinned
  version parsed from the redacted launch line: an unknown flag makes the
  row "not checkable" instead of being skipped, since its value would go out
  as a package name. Only `MAL-` ids flag a row; an incomplete OSV answer
  keeps the stored one and never writes a clean one; no state is rendered as
  "safe". Routes read the cache file and never wait for a lookup; a pending
  row only starts a background refresh, at most once a minute. Failures are
  logged without the error, which names the user's packages.
- **A skill's identity comes from the `skills` CLI lock files, and a private
  repository never reaches skills.sh.** `data/extensions/security/skill-audits.ts`
  matches a lock entry to a skill by the real path of its directory, never by
  name; a plugin skill's source is its marketplace's repository, which the
  connector puts on `SkillPlugin.repo`. Only a plain `owner/repo` GitHub source is looked up, and only after
  GitHub's API says the repository is public; `sourceUrl` is never read (it
  can carry a token). A pass is rendered as "no provider flagged it", and
  any answer other than 200 or 404 is incomplete, as with OSV.
- **Junie transcripts read differently** — Junie stores an event-sourced UI
  stream (`events.jsonl`), not a chat log: no assistant prose and no thinking, so
  a session renders as tool/terminal/file blocks plus a final result. Expected,
  not a bug. Older Junie sessions also lack a recorded `cwd` (no `projectDir` in
  `index.jsonl`) and group under the `(unknown — Junie)` project bucket.
- **Junie "subagents" are NOT embeddable by design** — Junie delegates by running
  `junie …` as a plain terminal command, so children are independent sessions
  with zero ID linkage to the spawner (only the coincidental prompt text).
  Matching command text to session prompts would be heuristic and fragile, so
  they intentionally list as separate top-level sessions.
- **Never `scrollIntoView({ behavior: 'smooth' })` across the transcript.**
  Turns are lazily sized (`content-visibility: auto` with a 280px intrinsic
  size in `session.css`), so their real heights replace the estimates as the
  viewport passes them and the document shrinks by tens of thousands of pixels
  mid-animation — the scroll lands far past its target (the jump-menu bug on
  nested subagents). Navigate with an instant jump plus `holdAnchor` from
  `useScrollRestore.ts`, which re-pins the element each frame until layout
  settles and yields to the reader's own scroll.
- **Cost is a local estimate** from token usage × rates; not real billing.
  Computed once at index time and stored. Rates auto-refresh daily from LiteLLM
  at runtime (`pricing.fetched.json`); `pricing.json` is the fallback/override
  layer for families and the default rate. Usage is deduplicated by billed API
  call (`message.id`): multi-block splits and fork/resume copies repeat usage
  across rows, and only the canonical row (elected at index time) is counted.
  pi/Codex/opencode also record the serving *provider*, and pricing's
  `providers` section overrides model rates for it entirely (shipped defaults
  zero-rate local runtimes like LM Studio/Ollama). Pricing changes apply
  **prospectively** — cost is stamped per event at index time, so only an index
  rebuild re-prices already-indexed history. Rates are interpolated into SQL, so
  `loadPricing` validates them — an unusable rate is dropped, not passed through.
  Fast-mode usage (`events.speed = 'fast'`: Claude Code's `usage.speed`, Codex's
  `priority` service tier) is priced only from an exact-id `models` entry's
  optional `fast` rate block — never a family/default/provider multiplier — so a
  model with no configured fast rate always prices standard.
- **Context & compactions come from the index, not from a live process.**
  `sessions.context_tokens` is the prompt size (input + cache read + cache
  write) of the LAST main-thread assistant row, and `compaction_count` counts
  main-thread rows of the file-keyed `compactions` aux table. The API reports
  both as *absent* (not 0) for agents whose format never records them — decided
  in `data/agents/capabilities.ts`, never inferred from the data. Context needs
  **prompt-sized** rows (Claude Code, Codex, pi, opencode, Antigravity): Junie
  sums every LLM call of a turn into one row and Grok records one total per
  user turn, so a "context" read from them would be a fabrication, not merely
  session-level like Copilot's. Compaction
  markers differ per agent: Claude Code's is a `system`/`compact_boundary` row
  (the 2025 format flagged the summary user turn `isCompactSummary`; mid-period
  files carry both, so boundaries win and summaries are only counted in files
  with no boundary); Codex's is the top-level `compacted` record (the
  `compaction` item and `context_compacted` event belong to the same
  compaction — never count them); pi's is the `compaction` entry; Copilot's is
  `session.context_changed` with reason `compaction`; Antigravity's is a
  `CHECKPOINT` starting `# Resuming from a compaction` (the desktop
  `{{ CHECKPOINT n }}` truncation scaffolding is not one). Normalizers synthesize
  the Claude Code system-row shape so the parser and the aux projection have one
  path; the window percentage is best-effort from pricing (`contextWindow`,
  LiteLLM `max_input_tokens`) and is never stored.
- **`loadFile` stages, then swaps — keep it that way.** It materializes the
  projection into temp tables *before* deleting the file's existing rows, so a
  failure while projecting (unreadable source, a bad rate reaching the
  interpolated cost expression) can't destroy already-indexed events. A
  transaction is not an option here — see the shared-connection note above.
  A projection drops base64 images before its JSON extractions, because each
  extraction copies the message: 359 MB of screenshots exceeded 12 GB.
- **A Claude Code transcript that grew is read from where the last load ended**
  (`data/indexing/read-position.ts`, `loadAddedLines`). The position in
  `read_positions` holds a checksum of every byte before it and the time and
  size of its `files` row, and it is deleted before the file's rows change and
  written after them. Added lines may only add events: a title or PR link that
  differs from the stored one, a compaction, a session that another machine also
  has, or changed rates mean a full read. New input to a row that depends on
  earlier lines must join that list, or the index differs from a rebuild's. Only
  a connector whose event rows each depend on their own line may declare
  `transcriptSql`.
- **`claudescope hook session-start` answers from stdin only** — it fires
  after a context compaction and prints the recovery pointer for that session.
  It must never touch the daemon (`ensureDaemon()` spawns and waits up to
  30 s), git, or the network: anything that blocks or exits non-zero shows up
  after every compaction in both harnesses. Recent sessions are deliberately
  NOT injected at session start (untrusted titles in every context, and
  `clear` asks for a fresh one) — that is the history skill's job, on demand.
  `plugins/claudescope/hooks/hooks.json` is shared by Claude Code and Codex:
  matcher `compact` only, no plugin-root variables, always exit 0.
- **Source paths reach DuckDB through `sqlPath()`, never `sqlString()`.**
  `read_ndjson` treats its path literal as a glob (`x[1].jsonl` reads
  `x1.jsonl`), so the path that is *read* is glob-escaped, while the
  `file_path` column and every `WHERE file_path =` keep the raw path because
  `files.path` is compared literally. Only the Claude Code connector reads
  source paths directly; the normalize cache's sha1 names carry no
  metacharacters. `sqlPath` also refuses a file dated before 1970 on Windows:
  DuckDB's stat of it throws an InternalException that invalidates the shared
  database until a restart. Node on Windows reports such an mtime wrapped past
  2038, never negative, so `mtimeMs < 0` alone never detects it there: test
  a stat'ed mtime with `isPreEpochMtime` (`util/mtime.ts`), as the sync
  upload does.
- **Every SIGTERM of a recorded daemon PID goes through `terminateDaemon`**,
  which checks ownership first (`daemonOwnsPid` → `planWedgeAction`): a crashed
  daemon's PID can be recycled by an unrelated process, so `stop`, `restart`,
  `update`, the wedged path, and the version-skew heal must never
  `process.kill` the pid from `daemon.json` directly. The record is written by
  the server after a successful bind (`CLAUDESCOPE_DAEMON=1`), not by the
  spawner, so a losing concurrent spawn can never clobber it.
- **Two counting rules for `events` aggregates** (`db/counting-rules.ts`):
  token/cost SUMs filter on `usage_canonical`; per-row COUNTS
  (`tool_use_count`, the `tool_names`/`skill_names` unnest,
  `tool_error_count`) exclude fork copies only (`toolCallRowsSql`) and never
  go through the usage election — Claude Code splits one message across rows
  and the elected row rarely carries the tool blocks. The parser applies the
  same per-`message.id` election to subagent run totals.
- **A sorted query ends in a unique key**, or tied rows swap between runs. A cost
  sum that is sorted goes through `costSumSql`: float sums differ in the last
  digits by row order. `stable-order.integration.test.ts` checks both.
- **Tool-error signal is a declared capability** (`toolError` in
  `data/agents/capabilities.ts`): a connector either sets `is_error` from its
  format's failure shape or emits `tool_error_count: null` — a real-looking 0
  is never fabricated. A new connector must be declared there; the conformance
  test walks the registry.
- **Agent knowledge stays behind the connector seam.** Per-agent facts live in
  `data/agents/capabilities.ts`; format-specific SQL or encodings (Codex's
  fallback-title stripping, Claude Code's memory dir slug) go through
  `AgentConnector` hooks (`fallbackTitleCandidateSql`, `projectMemorySlug`).
  `architecture-rules.test.ts` fails on any connector-id literal or
  `connectors/<id>/` import under `src/data/` or `src/routes/`.
- **A failed finalize is remembered.** `files` bookkeeping advances per loaded
  file, so `doReindex` latches `derivedDirty` (plus the touched session ids)
  until the search index is updated, and the idle early-return requires it
  clear. Never add an early exit that bypasses that flag.
- **A pass that only loaded files derives only what they touched.**
  `loadFile` reports the sessions a file had and has, and the billed calls it
  lost, before it deletes the old rows; sessions that share a billed call count
  as touched too. Every other pass (a removed or failed file, a relink, a
  reload, a copy that displaced another machine's, a dirty finalize, the first
  finalize on a connection) derives everything. New input to a `sessions` row
  must be part of that report, or it goes stale. The indexer loads a session for
  its file edits only when its rows with edit calls changed, and only for a
  connector that declares `fixedEditCalls`: an indexed edit call never changes
  and `loadSession` reads only the paths it gets. A connector that rewrites a
  row in place must not declare it.
- **Never `ALTER TABLE … DROP COLUMN` in the index, nor run
  `create_fts_index` on it.** DuckDB 1.5 never frees the other columns' blocks
  of such a table, and the index file grew by 9 MB with every search rebuild
  (plan 0152). 1.5.6 also leaks when an added column is updated; 2.0.1 does
  neither. The daemon logs `indexMb` with every refresh.
- **The schema `fts_main_events` marks an index that lost space up to 0.34.**
  `compactIndex` (`db/compact.ts`) copies the tables of such an index into a new
  file at the first start. Never drop that schema elsewhere: the space would stay
  lost, and a copy that failed would not be tried again.
- **Shutdown drains, then closes DuckDB** (`shutdown.ts`): SIGTERM/SIGINT wait
  up to `DRAIN_MS` (3.5 s) for an in-flight pass, close Fastify, then
  `closeConnection()` so the WAL is checkpointed; a pass still running skips
  the DB close. `DRAIN_MS` must stay under `daemon.ts` `EXIT_WAIT_MS` (5 s) or
  every `claudescope stop` reports a hung daemon.
- **The search index is keyed by `events.doc_id`** (`hash(file_path, uuid)`, unique per
  row). `uuid` repeats across fork copies, and the old fix — relaxing
  `scalar_subquery_error_on_multiple_rows` connection-wide — masked genuine
  multi-row scalar-subquery bugs everywhere; never reintroduce it.
- **A worktree folds into its repo before the project vote.** `project_cwd`
  is the modal cwd over ALL rows after folding `<repo>/.claude/worktrees/<name>`
  into `<repo>` — a main-thread-only vote moves root sessions into
  subdirectory projects. Resume uses `sessions.cwd`, the starting directory,
  because Claude Code files a transcript under the slug of the directory it
  started in. The TS and SQL folds share one pattern (`data/projects/id.ts`).
- **The session page gets image links, not image data** (`?images=url`,
  `data/sessions/images.ts`). Screenshots of one session can exceed the longest
  string Node can build, which made the route answer 500. Without the parameter
  images stay inline, for CLI `--json` readers.
- **The session page gets runs without their threads** (`?subagents=summary`,
  `data/sessions/subagent-summaries.ts`) and loads a thread when it is shown
  (`/api/sessions/:id/subagents`, `useSubagentThreads.ts`). For a connector with
  `subagentFiles` a run's totals come from the index, but only while its `files`
  row has the file's time and size and the run spawned no other; every other run
  is read in full. A new field of a run must come from the index or the head of
  its file, or every file is read again. On the page a run's `thread` may be
  absent: whatever needs it calls `hold`, which also keeps it fresh. A live page
  sends `settled`, a digest of the turns it has, and gets the turns after them.
- **The Claude Code reader drops bytes before it parses them**
  (`connectors/claude-code/claude-code.ts`). A line that names none of
  `READ_TYPES` is skipped, so a record type that the thread starts to use must be
  added there, or it vanishes without an error. With `imageChars: 0` long
  `"data":"` values are replaced by a mark, and a line whose mark is left after
  parsing (a PDF, a tool's input) is parsed again whole.
- **A session's answer is shared, limited and built in chunks.** Overlapping
  equal requests get the bytes of one build (`data/sessions/shared-answer.ts`),
  at most two builds run at a time, and a build stops when its last client has
  gone. The bytes stay shared until the last response has closed. Its key holds the files' fingerprint, or a page that reloads after a
  change could join a read that began before it. A connector's `loadSession`
  must reject once `opts.signal` is aborted, never return what it has so far
  (`connectors/read-each.ts` does it per file). `answerChunks` finishes before
  the first byte is sent, so an error still answers 500. It must stay
  byte-equal to `JSON.stringify` of the whole answer.
- **Sessions paging is stable by construction.** `GET /api/sessions` clamps
  `limit` (default 50, max 500), takes `offset`, and every sort order carries
  an `, id` tie-break so pages never overlap or skip on tied values. The
  unpaged match count travels in the `X-Total-Count` header
  (`SESSIONS_TOTAL_HEADER` in `shared`); the body stays `SessionMeta[]` so the
  CLI `--json` shape and the MCP tool are unchanged. `q` matches title, git
  branch, id, or model on the server — the web list sends it instead of
  filtering client-side, so a filter can find a session beyond the loaded page.
- **Ranked search has its own index, updated in every pass**
  (`db/search-index.ts`, `data/indexing/search-index.ts`). The `fts` extension
  can only rebuild its whole index, so it supplies just `stem` and the stop
  words. An update compares the text hashes in `search_docs` with `events`, so
  it needs no list of changed files, and it writes a document's hash last, so
  one that stopped halfway is completed by the next. Scores must stay equal to
  the extension's `match_bm25`, which a test compares; only a query that needs
  every word (one with a digit) differs, as it skips stop words and empty words.
  A ranked snippet marks the words the index matched (`matchedWordsSql`), not the
  query's text, so `makeRankedSnippet` must split words as `searchWordsSql` does.
  The tables are not in `SCHEMA_DDL`: a change there reads every transcript again.
- **Claude Code's directories are read again only when they changed**
  (`connectors/claude-code/discover.ts`). The key is `ctime`, as `mtime` can be
  set back, and a directory that changed less than 10 s before it was read is
  not trusted. Growth does not change a directory, so each transcript still
  gets its `stat`.
- **Codex walks its sessions dir once per pass.** `listRollouts()` remembers
  its last walk and `getCodexContext()` fingerprints that list instead of
  walking again per subagent rollout. Whole-file re-normalization of a
  changed rollout is deliberate: rows depend on cross-record correlation, and
  DuckDB re-reads the whole cache anyway.
- **Live state comes from the assembled thread, never from SQL rows or a
  process.** `data/live/state.ts` reads the tail of `assembleThread` output
  (tool-result-only rows are dropped there, so reason over items and blocks).
  A subagent run is active from its own tail and recency, never from the
  spawning call's result: Codex `spawn_agent` and background agents return
  at once. What a format can't tell is declared (`liveState`,
  `sessionEnd`, `agentMessages`), and inter-agent records go
  through the `interAgentSignals` connector hook. The live routes must not
  query DuckDB per request — candidates, metrics, and cost minutes come from
  `data/live/snapshot.ts`, refreshed in the background on `dataVersion`; a
  per-request query queues behind indexer passes (seconds on a real machine).
  A connector's `loadSession` must not read a large file synchronously: it
  freezes every other request. Live answers with the last known state when a
  session takes longer than `LOAD_WAIT_MS` to read.
- **A mirror machine is deleted only by its absence.** Discovery failures
  are isolated per (connector, machine): a throwing root, an unreadable
  mirror dir, or a torn `mirror/<id>/machine.json` preserves that machine's
  indexed files and normalize cache. Only an absent `mirror/<id>/` prunes them.
- **Download never prunes on doubt** (`sync/download.ts`). Nothing is created
  under `mirror/<id>/` before that machine's manifest decrypts and validates
  (a bare dir reads as a failed machine). Files are assembled in
  `mirror/<id>/.staging/`, never inside a connector root, and renamed in once
  verified. Prune, then `seq` and ETag, are written only after every file of
  the pass succeeded, in that order, so a crash before them refetches the
  manifest instead of trusting a 304.
- **One copy of a session is indexed across machines.** When a session id
  appears in files from several machines, `loadFile` keeps local first, then
  the lowest machine id, and decides on the staged event AND aux session ids
  before any insert, so a losing copy never writes events, titles, or PR
  links. Losers are listed in `shadowed_sessions` and reload when the winner
  is removed or drops the session. That row is written before the loser's rows
  are deleted: after a crash in between, only it tells that the copy exists. The
  first pass of a process, and the pass after a failed load, look for what a
  stopped load left: events without a `files` row, and shadowed copies without
  a winner. Until the retry, `files.session_id` still names the session of the
  last complete load, unless `detachRewrittenFile` found that the file holds only
  other sessions now. Then it is NULL, so no reader takes the file for the old
  session, whose old events can stay until the retry. A file that could not be
  read keeps its session, and every pass checks it again. File edits are read
  only from files that have indexed events of the session. The check compares
  `RawEvent.sessionId`, where every connector must put the index's session id.
- **Live and resume are local-only.** A mirror file's mtime is its download
  time, so every Live query (the snapshot and the detail route's fallback)
  filters on the local `machine_id`, and resume is never offered for a remote
  session.
- **A remote session's `project_cwd` is rewritten after the rebuild.**
  `applyProjectLinks` (`data/projects/links.ts`) moves remote sessions into the
  local project at the same path under home, or the one a manual rule in
  `project-map.json` names. Remotes of two machines that match only each other
  move to that path too, so a `project_cwd` under the local home may have no
  local session and no directory. The raw remote cwd then lives only in the
  `project_links` snapshot in `meta`, so read remote project paths from
  there. A rule or home change goes through `requestRelink()` (the
  `relinkOwed` latch, which rebuilds only `sessions`), never `derivedDirty`.
  Bump `LINK_RESOLVER_VERSION` when the matching changes, or an existing
  index keeps the old grouping.
- **Release is maintainer-only** and tag-triggered (npm Trusted Publishing /
  OIDC). See `CONTRIBUTING.md`.

See `CONTRIBUTING.md` for the full workflow, and `README.md` plus `docs/*.md` for user-facing docs.
