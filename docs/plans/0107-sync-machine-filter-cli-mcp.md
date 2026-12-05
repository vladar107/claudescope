# 0107 — Sync: machine filter in the CLI and MCP

- **Status:** done
- **Date:** 2026-12-05
- **PR:** [#152](https://github.com/vladar107/claudescope/pull/152)

## Context

Since #151 (plan 0106) `GET /api/sessions` and every `/api/analytics*` route
take `machine`, a machine id, but only the web passes it. Machine ids are
UUIDs from `machine.json`. The CLI and MCP show none of them except in
`sessions --json`, so a filter that takes only an id would be hard to use.
`GET /api/machines` already lists `{ id, name, isLocal }` from an in-memory map.
Kaneo CLA-24, part of CLA-6.

## Goal

`claudescope sessions|analytics --machine <id|name>` and a `machine` input on
the MCP `list_sessions` and `get_analytics` tools narrow results to one machine.
MCP session rows name the machine once several are known.

## Decisions

- **Accept an id or a name** (owner's choice over id-only and over a new
  `machines` command). The value is trimmed and resolves against
  `/api/machines` in this order:
  1. a known id, compared in lowercase because ids are lowercase UUIDs and
     a pasted id may not be;
  2. a name with exact case that matches exactly one machine;
  3. a name in any case that matches exactly one machine;
  4. otherwise an error.
  An unknown UUID passes through only while the list is empty. A daemon
  that the CLI has just started answers health before its machine map is
  seeded (the seed is not awaited, so that listen is never delayed), so the
  CLI and the MCP tools poll an empty list for up to 5 s before using it.
  In every other case an unknown UUID is an error, so a mistyped or
  invented id is not silently reported as "no sessions". The error lists
  the known machines as `name (id)`, with each name in `JSON.stringify`
  quotes because mirror names arrive through sync and are untrusted. On
  the MCP side the machine list in that error is wrapped in the
  recorded-history frame, the same frame that marks those names on session
  rows. The error sentence itself stays outside the frame. A name that two
  machines share asks for the id. An empty list gives "no machines known
  yet". On MCP, a blank `machine` means no filter, as it does for
  the API. The CLI rejects a blank `--machine`, like
  `--branch`.
- **Resolution is one pure function** `resolveMachine(machines, value)` in
  `agent/query.ts`, used by both the CLI query functions and the MCP tools,
  plus an `ApiClient.machines()` call that runs only when a machine is given
  or the MCP row suffix needs it. No server change: the API keeps taking ids
  only. The CLI's `runQuery` already prints any error thrown inside a query
  function as a one-line `✗ message` on stderr with exit 1, so a plain
  `Error` is enough. The MCP `guarded` wrapper returns it as `isError`.
- **The machine shows on MCP `list_sessions` rows only when more than one
  machine is known**, inside the existing `frameRecorded` block.
  Single-machine output does not change. The machine list is fetched in
  parallel with the sessions. When no `machine` was given, a failed fetch
  means no suffix rather than a failed tool. The CLI table
  does not change: a human knows their machine names, and `--json` carries
  `machineId`/`machineName`.
- **MCP `get_analytics` passes `machine` for every grouping.** Its existing
  `project` input stays tool/skill-only. Changing that is out of scope.
- **The MCP tool descriptions are the MCP documentation.** They say "id or
  name". `docs/agent-access.md` lists the tools without their inputs, so it
  does not change.

## Approach

One chunk, done by the orchestrator. It is an S change across tightly
coupled files, too small to split between workers.

1. `ApiClient.machines()` → `GET /api/machines`.
2. `agent/query.ts`: `resolveMachine`, `machine?: string` on `SessionsArgs`
   and `AnalyticsArgs`, resolved once and passed to `client.sessions`,
   `client.analytics` and `client.toolUsage`.
3. `cli.ts`: a `machine` string flag. `sessions` and `analytics` pass it, an
   empty value is a usage error (like `--branch`), and the help text lists it.
4. `agent/mcp.ts`: a `machine` input on `list_sessions` and `get_analytics`.
   `list_sessions` fetches the machine list once, for resolution and for
   the row suffix.
5. `docs/cli.md`: the flag, id-or-name resolution, and the error, which also
   applies under `--json` and is the place to see the known machines.

## Files affected

- `packages/server/src/agent/api-client.ts`: `machines()`.
- `packages/server/src/agent/query.ts`: `resolveMachine` and the args.
- `packages/server/src/cli.ts`: the flag, validation, and help.
- `packages/server/src/agent/mcp.ts`: the tool inputs and the row suffix.
- `docs/cli.md`: documentation.
- Tests (see below).

## Testing

- A table test on the pure `resolveMachine`:
  - a known id given in uppercase;
  - an exact-case name beating a same-letters name in another case;
  - a unique case-insensitive name;
  - a duplicated name, rejected, while the id still works;
  - a name that equals another machine's id: the id wins;
  - an unknown UUID with a non-empty list: an error;
  - an empty list: a UUID passes, a name gives "no machines known yet";
  - a hostile name, quoted in the error.
- A new integration test, `machine-filter-cli-mcp.integration.test.ts`, on
  the real Fastify app with a mirror fixture (`mirror-fixture.ts`, the
  `machine-filter.integration.test.ts` pattern). It covers a local machine
  and one mirror, with a session on each, and checks the wiring:
  - `querySessions` and `queryAnalytics` (model and tool grouping) narrow by
    the mirror's name;
  - an unknown name rejects with the list of known machines;
  - MCP `list_sessions` narrows, and each row names its machine;
  - MCP `get_analytics` narrows. MCP calls the client directly rather than
    through `querySessions`/`queryAnalytics`, so it needs its own check.
- In the existing single-machine `mcp.integration.test.ts`: `list_sessions`
  rows carry no machine suffix.
- Added after the final review:
  - `machineIdFor` waits while a just-started daemon's list is empty;
  - unfiltered MCP `list_sessions` survives a failing machine list;
  - the MCP error frames the names;
  - a blank MCP `machine` is no filter.

Each assertion is broken on purpose once (drop the pass-through, drop the
name match) to confirm it fails. Then `npm test`, `npm run typecheck`, and
markdownlint on the changed `.md` files.

## Risks / open questions

- If the seed takes longer than 5 s, a name typed after a daemon start is
  reported as unknown. That happens after a DuckDB bump downloads its
  extensions, or on a fresh install, which has nothing to seed from until
  the first pass. The error says no machines are known yet, so a retry is
  the obvious fix.
- After a restart, the machine list comes from the previous run's
  `machines` table until the first pass ends. A mirror that was synced or
  renamed while the daemon was down is unknown during that window, so
  `--machine` with its new name or id is rejected. The error lists the
  machines it does know.
- Follow-ups outside this plan: machine on search (CLA-25), a per-project
  machine filter (CLA-26), and `--machine` on `digest`
  (`/api/analytics/digest` takes it too, but the ticket names only `sessions`
  and `analytics`).
- Plan critique (advisor): its findings are folded in above. One finding was
  dropped: it claimed a non-`UsageError` prints a stack, but query functions
  run inside `runQuery`, which prints `✗ message`.
- Final review (two advisor reviewers, one against the spec and one against
  the code standards): no critical findings. Fixed: the cold-start window,
  framed names in MCP errors, a test for the failing machine list, a blank
  MCP `machine`, typed branches, helper order, a redundant unit case, and
  the plans index row. Kept as is: the session-writer fixture duplicates
  the one in `machine-filter.integration.test.ts`, because merging them
  would mean refactoring that test. Also kept: `--machine` on other
  subcommands is ignored, as other flags such as `--branch` are.
- Second review round: both tools now fetch the machine list through one
  helper, `knownMachines`, with the same poll and outside the frame. Only
  the resolution error's machine list is framed, so a daemon failure is
  never labelled as recorded data. The polling test uses fake timers.
