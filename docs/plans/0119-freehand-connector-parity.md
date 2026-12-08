# 0119 — FreeHand connector parity: sync, extensions, memory, interrupts

- **Status:** done
- **Date:** 2026-12-08
- **PR:** https://github.com/vladar107/claudescope/pull/173

## Context

The FreeHand connector ([0118](./0118-freehand-connector.md), PR #171) shipped
the transcript path and left out four things the format records:

- Sync between machines. It was declared `NO_SYNC_SUPPORT`.
- MCP servers and hooks from `~/.freehand/config.json`.
- The global memory file `~/.freehand/AGENTS.md`.
- User interrupts. FreeHand journals an `interrupt` record, but the connector
  is not in `INTERRUPT_SIGNAL`, so the count reads "unavailable".

The connector guide in `CONTRIBUTING.md` now requires a connector to ship every
capability its format records. This plan brings FreeHand to that bar.

Formats, from FreeHand's source (`freehand/mcp.py`, `hooks.py`, `session.py`,
`runtime/agent.py`, `usercommands.py`):

- `config.json` holds `mcp_servers`: `{ <name>: { command, args, env } |
  { url, headers } }`. `${NAME}` in `env` and headers is expanded from the
  environment.
- `config.json` holds `hooks`: `{ <event>: string | { command, timeout_s } |
  [those] }`. The events are `on_session_start`, `pre_bash`, `post_bash`, and
  `post_turn`. A repository cannot add servers or hooks.
- `$FREEHAND_HOME/AGENTS.md` holds the person's instructions for every
  session. The project's `AGENTS.md`/`CLAUDE.md` live in the repository.
- `runtime/agent.py` journals `{ ts, turn, kind: "interrupt" }` when the person
  interrupts a turn.
- FreeHand has no plugins and no subagent definitions. `~/.freehand/commands`
  holds user slash commands. Claudescope surfaces no standalone commands dir
  for any agent, so they stay out of scope.

## Goal

FreeHand sessions sync to other machines and load there exactly as they do
locally. FreeHand's MCP servers, hooks, and global memory appear in the
inventory with values redacted. The interrupt count is real.

## Decisions

- **Interrupts reuse Claude Code's marker.** The normalizer emits a user row
  with the text `[Request interrupted by user]` for each `interrupt` record,
  after it closes the pending call. The interrupt count, the digest, and live
  state then work through the existing `INTERRUPT_PREFIX` paths with no
  connector-specific SQL. This follows the pattern where normalizers
  synthesize Claude Code's compaction row. Rejected: a new canonical column,
  which would touch every connector's projection for one signal.
  - The marker row takes the deterministic uuid of its journal line, like
    every other row. A fork's copied `interrupt` line therefore lands in
    `copiedUuids`, carries `forked_from_session_id`, and the interrupt count
    (which excludes fork copies) counts it once.
  - Full-text search indexes the marker text, as it already does for Claude
    Code.
- **The companions are the whole session dir's read set.** These are
  `session.json`, `task.md`, every file in `log/outputs/`, and every file in
  `images/`. Each one goes through `isFileWithin(sessionDir, …)`. There are no
  shared files (`NO_SHARED_FILES`). The `trash/`, `snapshots/`, and `history/`
  dirs sit beside `sessions/` and are never read.
- **A fork's copied outputs resolve on a mirror only when its parent synced
  too.** `bashOutput` resolves the recorded session id under the root the
  fork was discovered in (`dirname(sessionDir)`), never the local sessions
  dir, accepts only a plain-name id, and reads through `readWithin`, so a
  remote fork never reads a local session of the same id. A fork's outputs live in the parent's dir, which is outside the
  fork's own dir, so they can't be the fork's companions. Parent and fork
  share a `cwd`, so opting the project in uploads both. A fork whose parent
  did not sync shows empty output for the copied calls, as it does locally
  once the parent is trashed. The session view re-reads outputs on every
  load, so a fork downloaded before its parent shows them once the parent
  lands. The change signal (`statFile`) also folds in the `log/outputs/`
  dir's mtime, so a failed call's indexed error text updates when its output
  lands, and the number of earlier siblings whose journal opens with the
  fork's first line, so a fork indexed before its parent arrives is marked
  as a fork once the parent appears.
- **Hooks get a third parser in `extensions/hooks.ts`.** `freehandHooks` is
  built on the existing `toHook`, so command redaction and the dropped `env`
  stay in one place. The other two parsers don't fit FreeHand's shape: Claude
  Code's uses matcher groups and Copilot's uses a versioned file.
- **Hooks under an event FreeHand never fires are skipped.** FreeHand runs
  only `on_session_start`, `pre_bash`, `post_bash`, and `post_turn`, so a
  misspelled event is not an active hook.
- **No `plugins()` and no `subagents()` methods.** FreeHand has neither
  concept, so the API reports `null`, not `[]`.
- **`globalMemory()` reads only `AGENTS.md` in `freehandHome()`.** That is
  the parent of the configured sessions dir, so a test that points
  `FREEHAND_SESSIONS_DIR` at a temp dir never reads the real home. There is no
  `projectMemory()`: the project's file is in the repository, and memory is
  read from home dirs only.

## Approach

Chunk tiers come from Jev's `plan-tier` preset.

### Wave 1: run in parallel; these chunks share no files

1. **Interrupts.** Jev: simple, 0.86. Model: Sonnet.
   - Steps:
     - In `normalize.ts`, the `interrupt` case keeps closing the pending call.
       It then appends a user event `[Request interrupted by user]` with the
       record's `ts`.
     - Add `freehand` to `INTERRUPT_SIGNAL` and update its doc comment.
     - Update the analytics-errors header comment that names only Claude Code.
     - Add a `NO_INTERRUPT_SIGNAL` set for the other connectors and a
       registry walk in a new `connector-interrupt-signal.test.ts` that fails
       on a connector in neither set. Missing this rule is how FreeHand's
       interrupts were missed.
   - Acceptance:
     - In `freehand.integration.test.ts`, a fixture with one `interrupt` makes
       `/api/analytics/errors` and the agent comparison report `interrupts: 1`.
     - A session whose journal ends on an interrupt reads `idle` in live state.
     - The session title is not the marker. The marker adds one user row to
       the message count and the activity chart, as Claude Code's does.
     - The marker lands after an interrupted partial `assistant` reply.
     - A fork of that session reports `interrupts: 1` across both sessions.
     - Reverting the normalizer change fails the count assertion.

2. **Extensions and memory.** Jev: complex, 0.72. Model: Opus.
   - Steps:
     - Add `freehandHooks(map, src)` to `extensions/hooks.ts`.
     - Add a new file `connectors/freehand/extensions.ts` exporting
       `freehandMcpServers()`, which calls `mcpServersFrom(config.mcp_servers,
       { scope: 'user', sourcePath })`.
     - Export `freehandHookEntries()` from the same file. Both functions read
       `config.json` in `freehandHome()` through `readJsonFile`.
     - Add `globalMemory()`, which returns `AGENTS.md` as one `MemorySource`.
       Copy the shape of Antigravity's `globalMemory`.
     - Wire all three into `freehand.ts`.
     - Never read `auth.json`, and never log the config.
   - Acceptance:
     - `extensions-secrets.test.ts` gains a FreeHand row that plants a secret in
       an MCP `env` value, an `args` entry, a URL query, a header value, and a
       hook command line in each hook shape: a string, an object, and an
       array.
     - No planted secret reaches `/api/extensions`.
     - Plugins stay `null`.
     - The memory route lists `AGENTS.md` when it exists and `[]` when it
       doesn't. This test goes in a new `freehand-extensions.integration.test.ts`,
       so chunk 1 alone edits `freehand.integration.test.ts`.

### Wave 2: after wave 1, because it edits `freehand.ts` and `agent-capabilities.ts`

1. **Sync.** Jev: complex, 0.72. Model: Opus.
   - Steps:
     - Add `sync: SyncFiles` to `freehand.ts`, following Grok's `sync` object.
     - Move `freehand` from `NO_SYNC_SUPPORT` to `SYNC_SUPPORT`.
     - Add FreeHand to `SYNCED_AGENTS`, `DEFAULT_ROOT` (`sessions`), and
       `writeAgentSession` in `test/mirror-fixture.ts`.
     - Add the FreeHand case to `test/sync-upload-fixture.ts` and `freehand: []`
       to `SHARED_FILES` in `sync-upload-matrix.integration.test.ts`.
     - The fixture holds every side file: `session.json`, `task.md`, a
       `log/outputs/t001_c1.txt`, and an `images/0001.png`.
     - Remove the `FREEHAND_SESSIONS_DIR` empty-dir override from
       `mirror-fixture.ts`. FreeHand then runs like the other synced agents.
   - Acceptance:
     - `connector-sync-files.test.ts`, `mirror-roots.integration.test.ts`, and
       the upload matrix pass with FreeHand in them.
     - On a mirror, the bash output and the image load the same as from the
       source root.
     - A test with a forked session synced alongside its parent: the fork's
       copied outputs resolve on the mirror, and the copied usage is billed
       once.
     - A local session with the parent's id holds a different output. The
       mirror's fork still reads the mirror parent's output.

### Wave 3: the orchestrator does this

1. **Docs.**
   - In `CLAUDE.md`, rewrite the FreeHand gotcha's closing "no sync yet" and
     add the interrupt marker.
   - In `docs/agents.md`, update the FreeHand row and its "What each agent
     records" entry.
   - In `docs/sync.md`, add tool output files to the list of per-session
     files that upload.
   - In this plan, set the status and the PR link, and update the index row.

## Coverage against the connector guide

| Guide item | FreeHand |
|---|---|
| Canonical tools, images | Shipped in 0118 |
| Subagents | Absent: `freehand -p` children record no parent |
| Compactions, tool errors, usage dedup | Shipped in 0118 |
| Interrupts | Wave 1, chunk 1 |
| Capability classification | Shipped; interrupts gain a "has not" set here |
| Sync | Wave 2 |
| MCP servers, hooks | Wave 1, chunk 2 |
| Plugins | Absent: no plugin concept |
| Memory | Wave 1, chunk 2 (global only) |
| Skills | Shipped in 0118 (`~/.freehand/skills`, counted by `SKILL.md` reads) |
| Subagent definitions | Absent: no subagent concept |
| Badge, docs | Shipped in 0118; docs updated in wave 3 |

## Files affected

- `packages/server/src/connectors/freehand/normalize.ts`: add the interrupt
  marker row.
- `packages/server/src/connectors/freehand/freehand.ts`: wire in `sync`,
  `mcpServers`, `hooks`, and `globalMemory`.
- `packages/server/src/connectors/freehand/extensions.ts`: new file that reads
  `config.json`.
- `packages/server/src/connectors/extensions/hooks.ts`: add `freehandHooks`.
- `packages/server/src/data/agent-capabilities.ts`: add FreeHand to
  `INTERRUPT_SIGNAL` and `SYNC_SUPPORT`.
- `packages/server/src/routes/analytics-errors.ts`: header comment only.
- `packages/server/test/`: `freehand.integration.test.ts`,
  `freehand-fixture.ts`, `extensions-secrets.test.ts`, `mirror-fixture.ts`,
  `sync-upload-fixture.ts`, and `sync-upload-matrix.integration.test.ts`.
- `CLAUDE.md`, `docs/agents.md`, and this plan with its index row.

## Testing

- `npm test` and `npm run typecheck`.
- Revert each fix once and watch its test fail: the interrupt marker, a
  missing companion (drop `images/` from `companions()`), and the hook
  redaction.
- Run the branch build read-only against the real `~/.freehand`, with a
  scratch `CLAUDESCOPE_HOME`:
  - The MCP servers, hooks, and `AGENTS.md` show in the app when present.
  - The real sessions still match their `meta.json` totals.

## Risks / open questions

- `log/outputs/` uploads whole. The three real sessions hold 116 to 332 KB
  each, well under the 8 MiB segment size. Outputs never change after they
  are written, so later pushes skip them. `task.md` is a companion because
  the normalizer reads it for a headless run's first message.
- An interrupt that lands between turns, with no pending call, still counts.
  FreeHand only writes the record while a turn runs, so this should not
  happen.
- `config.json` may hold settings Claudescope does not know. Only the
  `mcp_servers` and `hooks` subtrees are read.

## Outcome

- The plan critique and the final reviews found four gaps, all fixed with a
  test that fails without the fix:
  - reasoning cut off by an interrupt landing after the marker;
  - a synced output arriving after its journal;
  - a synced fork indexed before its parent;
  - misspelled hook events listed as hooks.
- The interrupt marker is also skipped as a fallback title, which covers
  Claude Code sessions too.
- Left as is: `log/outputs/` uploads with no size cap (116 to 332 KB per real
  session today).
