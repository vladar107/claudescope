# Claudescope — agent guide

A local, **read-only** viewer to browse, search and analyze the transcripts of
several AI coding agents, shipped as one npm CLI (`@vladar107/claudescope`).
Sessions are grouped into one project per working directory. `AGENTS.md` links
to this file.

This guide holds only the rules that the code, its comments and the tests do not
tell you. More detail:

- [`packages/server/src/connectors/CLAUDE.md`](./packages/server/src/connectors/CLAUDE.md):
  agent formats, skills and extension config. **Read it before you change a connector.**
- [`docs/agents.md`](./docs/agents.md): supported agents and their source paths.
- [`docs/architecture.md`](./docs/architecture.md): diagrams.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md): connector checklist, releases, channels.
- [`docs/plans/`](./docs/plans/README.md): why something was built the way it is.

## Layout

| Package           | Role                                                                    |
| ----------------- | ----------------------------------------------------------------------- |
| `packages/shared` | TypeScript types: the API and data contract of server and web.          |
| `packages/server` | Fastify API, DuckDB index, CLI and MCP server; serves the UI on `4317`. |
| `packages/web`    | Vite + React UI.                                                        |

- Each agent is a connector in `packages/server/src/connectors/`. Indexing,
  search, cost and threading are shared. Under `data/` and `routes/` no agent is
  named: per-agent facts go in `data/agents/capabilities.ts`, format-specific
  code behind an `AgentConnector` hook.
- `packages/server/src/data/` is grouped by domain. Import the file itself: a
  barrel would pull DuckDB into `cli.js`.
- `cli.ts` imports heavy modules lazily, as every CLI query is a new Node
  process. The bundle fails if `cli.js` statically reaches DuckDB or the MCP SDK.
- The bundle injects the version; never hardcode it. Publish metadata comes from
  the root `package.json`, not from `scripts/bundle.mjs`.

## Commands

```bash
npm run dev         # server on :4317 + Vite on :5317
npm test            # Vitest, run once
npm run test:browser # layout and scrolling in Chromium; build first
npm run typecheck   # tsc -b across all packages
npm run build       # shared → web → server
npm run bundle      # the publishable package in dist/
```

## Hard rules

- **Never write to an agent source**: the agents' home directories, opencode's
  database and config, `~/.agents/skills`.
- **App state lives in `~/.claudescope/`** (`CLAUDESCOPE_HOME`), never in the
  package. DuckDB's extensions go there too, not to `~/.duckdb`. Create it with
  `ensureStateDir()` and write files with `STATE_FILE_MODE`: it holds transcript
  text.
- **Settings resolve env > `settings.json` > default on every call**, so a change
  applies without a restart. Do not cache a getter's value.
- **Agent config routinely holds credentials.** It leaves a connector only
  redacted. Never log a parsed config or its parse error.
- **Never signal the PID in `daemon.json` directly.** Go through
  `terminateDaemon`, because the system may have given the PID to another process.
- **`claudescope hook session-start` answers from stdin only** and always exits 0:
  no daemon, git or network. It runs after every compaction.
- **Releases are maintainer-only.**

## Conventions

- Match the surrounding code. No drive-by refactors.
- Comments are short and only say why a non-obvious constraint matters.
- Run `npm test` and `npm run typecheck` after changes. Test the hard edges
  (malformed input, correlation, dedup, recovery), not happy-path glue. Tests
  never touch a real agent source: `test/sandbox-env.ts` redirects them all.
- When a review finds a *class* of bug, add a test for the rule, not for the one
  case, as in `architecture-rules.test.ts` and `connector-*-signal.test.ts`.
- [Conventional Commits](https://www.conventionalcommits.org), linear history
  (rebase, no merge commits), no AI co-author or "Generated with" trailers.
- Branches use a purpose prefix (`feat/`, `fix/`, `chore/`), never `agent/`.
- Non-trivial work has a plan in `docs/plans/NNNN-title.md`, listed in its index
  and linked in the PR. Copy a plan made in plan mode into the repo.

## Index and DuckDB

- **The indexer and every route share one connection.** Never open a transaction
  in the indexer: it would enclose the routes' queries. `loadFile` stages the new
  rows and then swaps them in. Only `migrateIndex` opens one, before the
  connection is shared. `getLoaderConnection()` reads large files and writes only
  to the in-memory `stage` database.
- **The index is a cache, but only evidence of corruption may discard it.** A lock
  conflict or a failed extension install is not such evidence.
- **Changing what is indexed:** bump the connector's `indexRevision`, or
  `SCHEMA_VERSION` when the values of every agent change. A DDL change needs no
  bump. Old rows are served until their file is read again, so code must accept
  the DDL default of a new column. When only the words of ranked search change,
  bump `WORDS_REVISION`; when only derived titles change, `TITLE_REVISION`: no file is
  read again.
- **Passes derive only what they touched.** New input to a `sessions` row must be
  part of what `loadFile` reports, and new input that depends on a transcript's
  earlier lines must force a full read in `loadAddedLines`. Otherwise the index
  differs from a rebuild's.
- **A stopped or failed load must be repairable.** The order of the writes in
  `loadFile`, the search index and `sync/download.ts` is deliberate. No early exit
  may bypass `derivedDirty`.
- **Absence deletes, doubt does not.** A source or mirror that could not be read
  keeps its indexed sessions and its cache.
- **A kept file is the agent's own file** while the original exists: a hard link. Never
  open one for writing, and never change its mode or times.
- **Do not mix originals and `kept/` in one session**, because connectors look for a
  parent or a child only below the same root. `kept/select.ts` has the one exception.
- **Counting:** token and cost sums filter on `usage_canonical`; per-row counts use
  `toolCallRowsSql`. Sort a cost sum with `costSumSql`, and end every sort in a
  unique key.
- **Paths that DuckDB reads go through `sqlPath()`**, because it treats them as
  globs. Comparisons with a stored path use the raw path.
- `uuid` repeats across fork copies; `doc_id` is unique per row.
- Never `ALTER TABLE … DROP COLUMN` or run `create_fts_index` on the index: the
  file grew without limit. Never drop the schema `fts_main_events` outside
  `compactIndex`, which uses it to find old indexes.
- Cost is stored at index time, so a new rate applies only to newly read events.
  Fast-mode usage is priced only from a model's own `fast` rate, never a multiplier.

## Sessions, Live and sync

- **What a format does not record is absent, never 0.** Declare it in
  `capabilities.ts`; do not infer it from the data.
- **Live reads the assembled thread**, not SQL rows or processes, and its routes
  never query DuckDB per request. A subagent runs or not by its own tail, as some
  spawning calls return at once.
- **Never read a large file synchronously** in `loadSession`: it stops all other
  requests. It must reject once `opts.signal` is aborted, never return a part.
- **One session can exceed Node's longest string.** The session page therefore
  gets image links and threads on demand. `answerChunks` must stay byte-equal to
  `JSON.stringify`. A new field of a subagent run must come from the index or the
  head of its file, and its `thread` may be absent on the page.
- **Live and resume are local-only.** Filter on the local `machine_id`: a mirror
  file's mtime is its download time.
- **A remote session's `project_cwd` is rewritten to a local path** that may not
  exist here. Its real one is in the `project_links` snapshot in `meta`. A rule
  change goes through `requestRelink()`; bump `LINK_RESOLVER_VERSION` when the
  matching changes.
- `project_cwd` is a vote over all rows, with worktrees folded into their
  repository. Resume uses `sessions.cwd`, where the session started.
- **No smooth `scrollIntoView` across a transcript.** Turns get their real height
  on the way, so it lands in the wrong place. Jump, then `holdAnchor`.
