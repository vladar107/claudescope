# Contributing to Claudescope

Thanks for contributing! This guide covers how to set up, make changes, and get
them merged. For the rules and conventions, see [`CLAUDE.md`](./CLAUDE.md)
(the source of truth, shared by humans and agents).

## Prerequisites

- [Node.js](https://nodejs.org) **22.15 or newer** (`node -v`) — matches the
  `engines` field in `package.json`.

## Setup & dev loop

```bash
npm install         # install workspace deps
npm run dev         # server (watch) on :4317 + Vite dev server on :5317 (HMR)
```

In dev, open the **Vite** URL (http://localhost:5317); it proxies `/api` to the
server. Useful commands:

```bash
npm run build       # production build (shared → web → server)
npm run serve       # run the already-built server without rebuilding
npm test            # Vitest (run once)   |  npm run test:watch
npm run test:browser # browser tests; run `npm run build` first (once: npx playwright install chromium)
npm run typecheck   # tsc -b across all packages
npm run bundle      # assemble the publishable single package into dist/
npm run screenshots # regenerate the README screenshots from synthetic demo data
```

`npm run screenshots` seeds the synthetic demo data, boots the app, and captures
every view in both light and dark themes via Playwright — run it when a UI change
makes the screenshots stale. The website uses copies of the same files. The run
needs network access: the `extension-checks` view shows live OSV.dev answers for
the demo MCP servers.

## How it works

npm-workspaces monorepo:

| Package           | Role                                                                 |
| ----------------- | -------------------------------------------------------------------- |
| `packages/shared` | TypeScript types — the API + data contract shared by server and web. |
| `packages/server` | Fastify API + DuckDB index (`@duckdb/node-api`); serves the built UI. |
| `packages/web`    | Vite + React UI (react-markdown, Shiki, Recharts).                   |

DuckDB reads the JSONL natively (`read_ndjson`) for indexing, full-text search,
and analytics; a small TypeScript parser assembles the threaded view for a single
session. The index is a **derived cache** — if it's ever corrupted (e.g. the
process is killed mid-write) the app discards and rebuilds it automatically.

Each agent is a **connector** (`packages/server/src/connectors/`). Claude Code
JSONL is projected per-row; the others (Codex spreads a session across record
types, Junie and GitHub Copilot CLI record an event-sourced stream, pi keeps
`cwd`/tool-results on separate records, opencode is a single SQLite database) run a `prepare()` pass
that normalizes a session to canonical NDJSON first — after that the indexing,
search, cost, and threading paths are all shared. Adding another agent is adding
another connector (see [Adding an agent connector](#adding-an-agent-connector)).

Tests use [Vitest](https://vitest.dev). Unit tests cover the thread/subagent
parser and pure helpers; the **integration suite** builds a real DuckDB index
from synthetic fixtures in a temp dir / temp DB — your real agent directories are
never touched — and exercises every API endpoint end-to-end via Fastify
`inject()`.

**Key rule:** the app is **read-only** over every agent source (`~/.claude`,
`~/.codex`, `~/.junie`, `~/.pi`, opencode's database); its own state lives in
`~/.claudescope/`. See [`CLAUDE.md`](./CLAUDE.md) for the rules and
[`docs/architecture.md`](./docs/architecture.md) for C4 architecture diagrams.

## Making changes

- **Match the existing code** — TypeScript, ESM, surrounding naming
  conventions. Don't refactor or "improve" code unrelated to your change.
- Keep comments short and use them only to explain why a non-obvious constraint matters.
- **Run `npm test` and `npm run typecheck`** before opening a PR. Add tests when
  the logic warrants it; don't add tests for trivial changes. **Keep tests
  focused on the weird stuff** — malformed/truncated JSONL, subagent correlation,
  cost dedup-by-`message.id`, stale-cache / index-corruption recovery, pricing
  refresh and fallback, connector quirks — not happy-path glue that can't fail.
- **Validate at boundaries** (user input, external data); trust internal code.

## Adding an agent connector

Supporting another coding agent means adding one **connector** — the index, search,
cost, threading, and UI paths are all shared, so you only implement the seam.
Use an existing connector as a template (`connectors/opencode/` is the most
complete: SQLite source, `prepare()` normalization, file-edit and image mapping;
`connectors/grok/` shows sync and the extensions inventory).

**A connector ships complete.** Every capability below that the agent's format
records is part of the connector's first PR, not a follow-up. A capability may
be declared absent only when the format does not record it, and the declaration
says why. Before writing code, read the agent's own source or docs for each
item on this list and note where the format keeps it.

Work through this checklist — the starred items are the ones that are easy to
forget and silently render nothing in the UI.

1. **Implement the `AgentConnector` port** in
   `packages/server/src/connectors/<agent>/` (interface in
   [`connectors/types.ts`](./packages/server/src/connectors/types.ts)): `id`,
   `label`, `sourceDir`, `roots()`, `discover()`, `eventsProjectionSql()`,
   `loadSession()` (it must reject once `opts.signal` is aborted, see
   `connectors/read-each.ts`), and `auxProjections()` (titles, PR links,
   compactions), and `secretScan` (which file holds the texts of a session, and how
   a line of it becomes texts with a place; a connector on the normalize cache
   passes `cache.secretScan`). If
   the raw format can't be projected per-row by DuckDB (multiple record types, a
   separate `cwd`/result record, a SQLite DB), add a `prepare()` pass that
   normalizes a session to **canonical NDJSON** first (the Codex / pi / opencode
   pattern). The projection must emit every column in `PROJECTED_COLUMNS`
   ([`db/event-columns.ts`](./packages/server/src/db/event-columns.ts)); build it
   with `eventsSelectList` or `canonicalProjectionSql`.
   When a session spans several files, add `statFile()` so a change to any of
   them triggers a re-index.

2. **Register it** in
   [`connectors/registry.ts`](./packages/server/src/connectors/registry.ts) (the
   `connectors` array).

3. **Resolve its source dir from a setting** in
   [`settings.ts`](./packages/server/src/settings.ts): add an entry to the
   settings table (`key`, `envVar` such as `FOO_SESSIONS_DIR`, `group:
   'sources'`, `connectorId`, a default under `homedir()`) and a getter, and
   read the getter from `sourceDir` and `roots()` on every access, so a
   Settings-page change applies without a restart. The startup banner and
   sidebar (`routes/sources.ts`) then list it. Add the env var to
   `SANDBOXED_SOURCE_ENV` in `test/sandbox-env.ts`, which points every source
   into a throwaway home before each test file (`sandbox-env.test.ts` fails
   until you do), and to the scripts that already set `GROK_SESSIONS_DIR`.

4. **★ Map tools to canonical names so the reader and tabs work.** The UI keys
   off canonical tool names, so normalize the agent's tools (see
   `connectors/opencode/normalize.ts`):
   - **File edits/writes → `Write` / `Edit` / `MultiEdit`.** This is what feeds
     the **Files changed** tab and the per-file red/green diffs. An agent that
     edits via some other mechanism (opencode's `apply_patch`, a custom tool)
     **must** be translated, or the tab silently shows nothing.
   - **`read` → `Read`, shell → `Bash`**, so those blocks get the right preview;
     pass other tools through by name.
   - **★ Pasted screenshots / images → `ImageBlock`** (`{ type: 'image', source:
     { type: 'url' | 'base64', … } }`, see
     [`shared/src/events.ts`](./packages/shared/src/events.ts)), or images won't
     embed in the transcript.
   - **★ Subagents** nest under their parent through a canonical `Task` call
     and `is_sidechain` rows. Use only a link the format records (a parent id,
     a spawn result naming the child). With no recorded link, children stay
     top-level sessions and the capability table (step 6) says
     `subagentLinkage: false`.

5. **★ Emit the canonical shape of every signal the format records**, so the
   shared analytics count it:
   - **Compactions** as a `system`/`compact_boundary` row plus the
     `compactions` aux projection.
   - **Tool errors** as `is_error` on the tool result.
   - **User interrupts** as a user row whose text starts with
     `INTERRUPT_PREFIX` (`[Request interrupted by user`).
   - **Usage** per billed call with a stable `message_id`, so copies of the
     same call (forks, resumes, split rows) are billed once.

6. **★ Add the connector's entry to the table in
   [`data/agents/capabilities.ts`](./packages/server/src/data/agents/capabilities.ts)**:
   usage granularity, prompt-sized usage, compactions, tool errors,
   interrupts, refusals, live state, inter-agent messages, session end, subagent
   linkage, skill, subagent and MCP invocation, surface, and fork-stable tool
   ids. Every field is required, so typecheck fails until each one is
   answered, and the fitness tests (`connector-*-signal.test.ts`) walk the
   registry. The tool-error,
   skill, and subagent tests run one fixture per connector from
   `test/connector-fixtures/<id>.ts`: add that module and its entry in
   `connector-fixtures/index.ts`. Other `true` entries need a fixture proving
   the signal is emitted: in that signal's test, or for interrupts in the
   connector's integration test. No test catches a wrong
   answer for prompt-sized usage or compactions: check both against the format
   by hand.

7. **★ Sync between machines.** Implement `sync: SyncFiles`; having it is
   what makes the agent sync:
   - `companions()` lists every file besides the transcript that indexing or
     `loadSession` reads for that session (metadata, tool outputs, images,
     subagent links), limited to the session's own dir with `isFileWithin`.
   - `sharedFiles()` and `filterShared()` cover cross-project files (Junie's
     `index.jsonl`, Antigravity's `history.jsonl`). Use `NO_SHARED_FILES` when
     there are none. `madeShared()` is for a source that must not leave the
     machine, such as a database, or is outside the root, such as Codex's
     `session_index.jsonl`: it makes the text to upload instead.
   - Add the agent to `SYNCED_AGENTS`, `DEFAULT_ROOT`, and `writeAgentSession` in
     `test/mirror-fixture.ts`, to `test/sync-upload-fixture.ts`, and to
     `SHARED_FILES` in `sync-upload-matrix.integration.test.ts`. The fixture
     must hold every side file the format has; `connector-sync-files.test.ts`
     then checks that a mirror built from the upload loads the session exactly
     like the source root.
   - Leave `sync` out only for a source that can't be split per session,
     such as opencode's single database holding every project.

8. **★ Extensions inventory** (`/api/extensions`). Implement `mcpServers()`,
   `hooks()`, and `plugins()` for whatever the agent configures in its home
   dir. Build every entry through `connectors/extensions/` (`mcpServersFrom`,
   the hook parsers, `readPluginBundle`), which reduce `env` and header values
   to key names and redact command lines, args, and URLs. Leave a method out
   only when the agent has no such concept. Add the agent to
   `extensions-secrets.test.ts` with a secret planted in every config shape it
   reads. Never read a credentials file, and never log a parsed config or its
   parse error.

9. **Memory, skills, and subagent definitions.** Implement `globalMemory()`
   and `projectMemory()`, `skills()`, and `subagents()` for whatever the agent
   keeps. **Invariant: read only from the agent's own home dir** — never from
   the user's project directories. Return `[]` when the user has none (the
   empty state is first-class); leave the method out when the agent has no
   such concept.

10. **★ Add the agent badge** — without it the agent shows a raw id with no color:
    One entry in [`packages/web/src/agents.ts`](./packages/web/src/agents.ts)
    covers the badge, the filters and the charts: a short label, the `tint` of
    the badge border and background, and the text and series color for the
    `dark` and `light` themes. **Use the agent's official/corporate brand hue**
    (matching the existing ones: Anthropic coral, OpenAI teal-green, JetBrains
    green, …), and keep `dark` and `light` legible on their backgrounds.

11. **Tests.** Add synthetic fixtures in a temp dir / DB (never touch real agent
    dirs) and **focus on the weird stuff** — the normalization quirks, malformed /
    truncated input, cost dedup, threading edges — not happy-path glue. Before
    the PR, parse a few real sessions read-only and compare token and tool-call
    totals with whatever the agent reports itself.

12. **★ Update every doc that enumerates the agents — keep them in sync:**
    - [`README.md`](./README.md): the agent list in the intro and the
      **What it can do** list.
    - [`docs/agents.md`](./docs/agents.md): the **Supported agents** table and
      **What each agent records** (any format quirk worth calling out).
    - [`docs/configuration.md`](./docs/configuration.md): the env-var table.
    - [`docs/sync.md`](./docs/sync.md): **What is uploaded**, if the agent keeps
      shared files or cannot sync.
    - The website copy, if the agent list or a headline feature changed: it
      lives in the `claudescope/` folder of the `vladar107/ramazaev.dev`
      repository.
    - [`SECURITY.md`](./SECURITY.md): the **Filesystem → Reads** list of read-only
      source dirs.
    - [`connectors/CLAUDE.md`](./packages/server/src/connectors/CLAUDE.md): a short
      section with the format facts that the code does not show.
    - The **How it works** list of normalized formats above, if `prepare()` is
      involved.

## Commits & history

- Use [Conventional Commits](https://www.conventionalcommits.org):
  `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`.
- **Do not add AI co-author or "Generated with" trailers.** Keep history clean
  and human-authored.
- **Keep history linear.** Rebase your branch onto `main` (`git rebase main`) —
  do **not** create merge commits. PRs land via fast-forward, rebase, or squash;
  never a merge bubble. Resolve conflicts by rebasing, not merging `main` back in.

## Working with agents

Using an AI agent is welcome. One rule:

- **If an agent did non-trivial work, commit its plan** under `docs/plans/`
  (`NNNN-title.md`, start from `TEMPLATE.md`) and **link it in the PR**. This
  keeps the reasoning and decisions in the repo. See
  [`docs/plans/README.md`](./docs/plans/README.md). Trivial one-line fixes don't
  need a plan.

## Pull requests

- Open a PR against `main`; fill in the template (it loads automatically).
- Make sure CI is green (typecheck, build, tests).
- Keep PRs focused — one logical change per PR.

## Releasing (maintainers only)

Releases are **maintainer-only** and **tag-triggered** — never published from a
laptop. Publishing uses npm **Trusted Publishing (OIDC)**; there is no
`NPM_TOKEN` secret, and provenance is attached automatically.

**Release notes are human-curated.** Write a short, highlight-first changelog and
embed it in the version commit + annotated tag via `npm version -m` (the first
line stays `%s` so the version leads). The workflow mirrors that tag message to a
**GitHub Release** verbatim (`--notes-from-tag`) — notes are never auto-generated.

```bash
# 1. Draft the highlights (most-important first), then bump + tag with them:
npm version minor -m "%s

- <headline change>
- <another notable change>"
# (patch / minor / major per SemVer — bumps package.json, commits, annotates the tag)

# 2. Push the bump commit AND the tag:
git push --follow-tags   # the tag triggers .github/workflows/release.yml
```

The release workflow runs as independent jobs: a **`validate`** gate (tag matches
`package.json` + tests) → **create the GitHub Release** → then the channels. `npm`
(bundle + publish) and `nix` (flake build) run in parallel; **`brew`** runs after
`npm` because its formula points at the published npm tarball. The registry takes
5–15 min to serve a freshly published tarball, so `brew` polls for it (up to
~30 min); a release therefore takes 10–30 min end to end and needs no re-run.
Because the channels are independent jobs, a failure in one (e.g. a stale Nix
hash) does **not** block the others — just re-run that job. We follow
[SemVer](https://semver.org). Do not re-tag an already-published version (the
publish step will fail).

### Distribution channels

Homebrew and Nix both **wrap the published npm package** — no separate build
artifacts. They're kept in sync automatically:

- **Homebrew** — the release job rewrites `Formula/claudescope.rb` in the separate
  [`vladar107/homebrew-tap`](https://github.com/vladar107/homebrew-tap) repo,
  pointing it at the new npm tarball + sha256. This cross-repo push needs a
  fine-grained PAT with `contents: write` on that repo, stored as the
  **`HOMEBREW_TAP_TOKEN`** secret (`github.token` cannot push to another repo).
- **Nix** — `flake.nix` lives at the repo root and builds from source, so Nix pins
  by git commit (no URL to bump). Its dependency hash is **version-independent**:
  the flake feeds `fetch-npm-deps` a copy of `package-lock.json` with the project
  version neutralized (`depsLock`), so a version bump never changes the hash.
  **Releasing needs no Nix and no hash step** — just `npm version` + push. The hash
  only changes when dependencies *actually* change (add/remove/upgrade a package),
  which the CI `nix` job catches on the PR; to update it then, set the hash to
  `lib.fakeHash`, run `nix build .#claudescope`, and paste the `got:` value back.
  A genuine build break only fails the `nix` job — since channels are independent,
  npm and Homebrew still publish.
