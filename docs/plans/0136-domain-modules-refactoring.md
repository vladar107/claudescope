# 0136 — Domain modules: fewer files per feature

- **Status:** done
- **Date:** 2026-12-23
- **PR:** [#194](https://github.com/vladar107/claudescope/pull/194),
  [#195](https://github.com/vladar107/claudescope/pull/195),
  [#196](https://github.com/vladar107/claudescope/pull/196),
  [#197](https://github.com/vladar107/claudescope/pull/197),
  [#198](https://github.com/vladar107/claudescope/pull/198),
  [#199](https://github.com/vladar107/claudescope/pull/199),
  [#200](https://github.com/vladar107/claudescope/pull/200),
  [#201](https://github.com/vladar107/claudescope/pull/201),
  [#202](https://github.com/vladar107/claudescope/pull/202),
  [#204](https://github.com/vladar107/claudescope/pull/204),
  [#205](https://github.com/vladar107/claudescope/pull/205)

## Context

Every feature touches many files. Measured on the 88 `feat` commits since
2026-07-01 that changed package code (tests excluded): the median touches 7
source files, a quarter touch 13 or more, and 21 touch 15 or more. 17 of them
edited five or more connector folders at once. `shared/src/api.ts` changed in
40 of the 88.

What already works and must stay: the connector seam, no value-import cycles
in the server, no agent ids under `data/` and `routes/`, stage-then-swap
loading, and tests that encode rules.

### Weak places

| # | Where | Principle broken | Evidence |
| - | ----- | ---------------- | -------- |
| 1 | An event column is spelled out in the DDL, `CANONICAL_COLUMNS`, `CanonicalRow`, `loadFile`, the Claude Code SQL and each `toCanonicalRows` | DRY | Eight normalizers build the same row by hand. `speed` is named in 12 files, and seven of them are normalizers that can only say `null`. `INSERT INTO events SELECT *` also relies on column position |
| 2 | `data/agent-capabilities.ts`: one table per signal, keyed by agent id | Cohesion | 311 lines. 12 signals carry a hand-kept `NO_X` set, and one agent's facts are spread over all of them |
| 3 | A query parameter is declared in the shared type, the route's `Querystring`, the web client's params type and its `qs({...})` list | DRY | The machine filter changed 15 source files for the API, then 6 more for the CLI and MCP |
| 4 | An agent's label and colours live in three web files | Information expert | `AgentBadge.tsx`, `chart-common.tsx`, `browse.css` (18 rules) |
| 5 | Skills, subagents, MCP servers, hooks and plugins are one concept built as three pipelines and ten connector hooks | DRY, missing domain concept | With the nouns renamed, about 80% of the distinct lines in `subagents.ts` also occur in `skills.ts`. Project scope for three kinds changed 44 source files, 35 of them connector readers |
| 6 | `data/index.ts` | Single responsibility | 1,214 lines: pass scheduling, mirror scan, machines, cost SQL, loading, shadowing, sessions rebuild, titles, FTS |
| 7 | SQL and aggregation live in route handlers, and routes import each other | Separation of layers | 14 route files query DuckDB; eight imports go from one route to another |
| 8 | Pages hand-write load/error/abort state | DRY | `AnalyticsPage.tsx` holds seven copies of one fetch effect |
| 9 | `data/` and `shared/api.ts` are grouped by technical layer | Cohesion | 1,196 lines of unrelated contracts in one file; the domain is only visible in file-name prefixes |

The common cause of 1 to 4 is one violation: **a fact is repeated by every
consumer instead of being stated once by its owner**, so a change to one idea
becomes a change to every list that mentions it (shotgun surgery). Those four
drive the number of files per feature. 5 to 9 mostly cost reading time.

## Goal

A feature states a new fact once and changes only the code that behaves
differently. The refactoring steps change nothing in the HTTP API, the CLI, the
MCP tools, the index contents or the UI. The bugs found on the way are fixed
after them, in commits of their own.

| Change | Source files before | After |
| ------ | ------------------- | ----- |
| New event column that one agent records | 13 or more per commit, some with other work in it | 2: column spec, that connector; plus whatever reads it |
| New filter on the analytics routes, API only | 15, including the new column | 5: shared query type, scope filter, and the three routes that pass on chosen fields |
| The same filter in the CLI and MCP | 6 more | unchanged by this plan |
| New agent, outside its own folder | 8, two of them one-off | 4: registry, settings, capability table, web agent identity |
| New signal | one file plus the connectors that record it | the same, but one agent's facts read as one block |

The first, second and fourth row were measured by building a trial column, filter
and agent on the finished code and counting the files.

## Domain

The vocabulary, used for folder names in `server/src/data/`, `shared/src/api/`
and, where a page exists, `web/src/pages/`:

- **agents** — who wrote the transcript: identity, capabilities
- **indexing** — files to events: discovery, load, sessions rebuild, FTS, cost
- **sessions** — one transcript: thread, title, window, fingerprint
- **projects** — where work happened: cwd folding, links, machines
- **analytics** — aggregates over sessions, including the digest
- **insights** — findings built from analytics and extensions
- **extensions** — what an agent loads: skills, subagents, MCP, hooks,
  plugins, and their security checks
- **memory**, **live**, **pricing** — as today

`insights` is its own module because `extensions` needs the counting rules of
`analytics` and the unused-extension findings need `extensions`; inside
`analytics` that would be a circle. `analytics-metrics.ts` holds rules, not
queries, and moves below all of them, to `db/counting-rules.ts`.

`sync/`, `connectors/`, `db/`, `agent/` (CLI and MCP) keep their places.

## Decisions

- **Column spec in a leaf file, `db/event-columns.ts`** — `canonical.ts` imports
  `db/duckdb.ts`, which imports `db/schema.ts`, so a spec in `canonical.ts` would
  be an import cycle. The DDL text is hashed and any difference rebuilds every
  user's index, so the generated DDL must be byte-identical.
- **A connector may leave out a column** — `eventsSelectList` and the cache
  projection fill it with the default the DDL declares, or NULL. Without this,
  Claude Code's hand-written SQL changes for every column it never records. A
  test compares the fields of `EventRow` with the columns.
- **Capabilities stay in one file, turned by agent** —
  `Record<AgentId, AgentCapabilities>` with every field required, so a missing
  answer is a type error and the `NO_X` sets go. Rejected: a required field on
  each connector, which would turn a one-file classification into nine edits;
  new signals are more frequent than new agents. Unknown ids keep today's
  defaults. Sync support is derived from the connector's `sync` hook.
- **Domain folders inside the existing layers, not full vertical slices** —
  routes stay thin adapters, so the package layout, the bundle guard and the
  connector seam survive. No barrel files: `cli.ts` reaches `project-id.ts`
  statically, and a barrel would pull DuckDB into the CLI bundle.
- **SQL stays SQL, and no endpoint framework** — no ORM, query builder or client
  generator.
- **Refactor and behaviour never mix** — bugs found on the way are fixed in
  their own commits, after the refactoring.

## Approach

Each step is its own PR and leaves `main` releasable. The bug fixes are the last
PR of the stack.

### Part 1: fewer files per feature

1. **Safety net.** Golden tests recorded on `main`: canonical rows per connector,
   `events` and `sessions` rows after a full index, JSON of the read routes. This
   needs a new Claude Code fixture and normalised paths, ids and times. Add the
   architecture rules that hold today.
2. **One event row.** The column spec, and a `messageRow(event, base, overrides)`
   builder in place of the hand-written rows. Overrides keep the known quirks:
   `tool_error_count` null or 0, Junie's text with tool calls and its empty
   `subagent_names`, pi's own subagent names, `model || null` in Grok and
   FreeHand, the usage-only rows of Codex and FreeHand. Inserts name their
   columns.
3. **Capability table by agent.** The accessor functions stay, so consumers do
   not change.
4. **One query contract, one web agent file.** Routes use a `RawQuery<T>` of the
   shared query types (query strings arrive as strings), with the missing types
   added; the web client serializes the whole params object. Label, tint, dark
   and light colour move to one `agents.ts` that sets CSS variables.

### Part 2: readability

1. **Extensions.** One inventory engine for skills and subagents with a strategy
   per kind. A declarative table of directories and files per agent and kind was
   planned too and dropped: the connectors already name their paths in one-line
   calls (`projectSkillsIn(dir, ['.agents/skills'])`), and the hook and plugin
   readers differ in parsing, not in paths, so a table would add a second place
   to look.
2. **Thin routes.** SQL and the shared helpers (`toIso`, `makeSnippet`,
   `rowToSessionMeta`, `computeStreaks`, `errorSignalsByAgent`) move to `data/`.
3. **Split the indexer.** Cost SQL, machines, load, sessions rebuild, titles and
   the FTS SQL move out. The pass keeps its latches and sets them after the
   call, because a module cannot assign an imported binding.
4. **Domain folders**, and `shared/src/api.ts` split behind the same export.
   The pass itself becomes `data/indexing/index.ts`. The known machines belong to
   `projects`: with them in `indexing`, both `projects` and `sessions` imported
   `indexing` back.
5. **Web.** A `useApi` hook with an `enabled` flag that keeps previous data, then
   split the large pages. The hook clears an old error when it reloads. The three
   Analytics fetches that kept it never displayed it. `AnalyticsPage`,
   `AgentExtensionsPage` and `LivePage` are split by component. `SyncTab` and
   `SettingsPage` are each one component over shared state and stay whole, and so
   do pages with polling or paging, which `useApi` does not cover.

### Bugs fixed on the way

- **Stable order.** Rows that tie on their sort value had no fixed order, so
  search hits, analytics rows and a session's model list could swap between
  runs. Every query now ends its sort with a unique key. Costs are compared
  rounded, because the same amounts can sum to different last digits.
- **Connectors agree on shared columns.** An unknown model is always NULL (the
  empty string gave a blank row next to "unknown"), a message without prose is
  always `''`, and Claude Code no longer counts a skill name with a comma as
  several skills.
- **MCP tool descriptions** take the agent ids from the capability table; one of
  them lacked Grok and FreeHand.

These change stored values, so `SCHEMA_VERSION` goes up and each index rebuilds
once. The rebuild also prices history at the current rates.

## Architecture tests

Plain Vitest over the TypeScript parser already in the repo, no new dependency.
A rule that does not hold yet starts with a list of known exceptions that may
only shrink.

| Rule | On `main` before | Now |
| ---- | ---------------- | --- |
| No value-import cycles | held | holds |
| `connectors/` imports no value from `data/` or `routes/` | held | holds |
| No agent ids in `agent/`, `sync/` | held | holds |
| Agent ids in `web/` only in the identity file | 3 exceptions | holds |
| The fields of `EventRow` are the event columns | not checked | holds |
| `routes/` runs no queries | 14 exceptions | holds |
| No route imports another route | 8 exceptions | holds |
| Only the listed imports between domain modules, without circles | not checked | holds |

No file-length limit: it invites splitting by size instead of by domain.

## Files affected

- Part 1: `db/event-columns.ts` (new), `db/schema.ts`, `connectors/canonical.ts`,
  the normalizers, `loadFile` in `data/index.ts`, `data/agent-capabilities.ts`,
  the routes' query types, `shared/src/api.ts`, `web/src/api/client.ts`, the
  three web agent files
- `packages/server/test/` — golden tests, architecture rules, the contract test
- `CLAUDE.md`, `CONTRIBUTING.md` — the connector checklist, in the PR that
  changes it

## Testing

- Golden outputs identical before and after every refactoring step. The bug fixes
  change them on purpose, and only where a fix explains it.
- `npm test`, `npm run typecheck`, `npm run bundle`, and `npm run bench:compare`
  for the event row and the indexer split.
- An index built on `main` opens without a rebuild after step 2.
- Web changes: Playwright screenshots of the touched pages before and after.

Results: the goldens are identical at every refactoring step. The benchmark shows no
regression over five alternating runs, and 134 captured page states differ only
in rendering noise and in the order of tied rows.

## Risks and decisions

- The indexer's guarantees depend on statement order, so its split moves code
  and changes only where the latches are set.
- Moving files conflicts with open branches; that affects Part 2 only.

Decided by the maintainer on 2026-12-23:

- Both parts, one after the other, starting with the golden tests.
- Domain folders inside the layers, with the vocabulary above.
- The steps are stacked PRs, each based on the one before, with the bug fixes on
  top.
- The one-time index rebuild of #204 reloads the largest transcripts, which ran
  out of memory and held up every request. #205 fixes that, so the two ship
  together.
