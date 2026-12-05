# 0106 — Sync: machine on sessions in the API and UI

- **Status:** done
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/151>

## Context

Card 2 of [plan 0102](./0102-cross-machine-sync.md) (Kaneo CLA-15). Card 1
([0103](./0103-sync-multi-root-indexing.md)) stores `sessions.machine_id` and
a `machines (id, name, is_local)` table, refreshed by the indexer. No API
returns either yet, and nothing in the UI tells a remote session from a local
one.

## Goal

Every session in the API carries its machine; `GET /api/sessions` and the
analytics routes take a `machine` filter; session list rows and the session
header show a machine badge once more than one machine is known.

## Decisions

- **The name is looked up at read time, in memory.** `SessionMeta` gains
  `machineId` (from `sessions.machine_id`) and `machineName`, taken from an
  in-memory id-to-name map that `refreshMachines` keeps with the `machines`
  table. `refreshMachines` runs on every indexer pass, idle ones included, so
  a local rename or a rewritten mirror `machine.json` shows within one pass
  with no reindex (0102). `rowToSessionMeta` reads the map, so the sessions
  routes and the Live snapshot get the name with no SQL join: paging, the
  `, id` tie-break, and the Live no-query rule are untouched. The Live
  snapshot already selects every `sessions` column, `machine_id` included.
  No schema change, and no added work in an idle pass.
- **`GET /api/machines`** returns `MachineInfo[]` (bare array), local first,
  then by name, from the same in-memory map, so it never disagrees with
  `machineName` and queries nothing per request. The map is seeded from the
  `machines` table at startup, without delaying listen, so names are there
  before the first pass ends. A mirror whose `machine.json` is torn
  keeps its last good name, because the indexer keeps that machine's row. The
  badge shows the first 8 characters of the id when the name is missing or
  equals the id. The web hides the badge and the filter while it
  returns one machine. Rejected: inferring "more than one machine" from the loaded
  page of sessions, which flips as the list pages.
- **`machine` is a machine id**, on `SessionsQuery` and on `AnalyticsScope`.
  `scopeFilters` turns it into a clause on the session's machine, so all
  eight analytics routes get it from the one helper. Routes that aggregate
  `events` without a sessions join filter through
  `session_id IN (SELECT id FROM sessions WHERE machine_id = ?)`: every
  `events.session_id` (subagent and sidechain rows re-key to their root) is a
  `sessions.id`, and shadowing keeps one machine's copy per session, so this
  matches `sessions.machine_id` exactly. The value is validated at the route
  boundary (a single string; a repeated param arrives as an array and matches
  nothing) and always reaches SQL through the existing `sqlString` helper,
  never raw. An unknown id matches nothing and an empty one means no filter;
  neither is an error. The all-time streaks of the activity and digest
  routes honour it too, so a machine-scoped page never shows another
  machine's streak.
- **Web:** a `MachineBadge` next to `AgentBadge` in `SessionList` rows and
  the `SessionPage` header, and a machine filter in `SessionList` that copies
  the agent filter; a selected machine that leaves `listMachines()` resets the
  filter. The analytics page sends no `machine` in this card.
- **Out of scope:** CLI `--machine` and the MCP tools, and a machine on
  search hits; candidates for follow-up cards. Live needs no badge: it is local-only
  by design.

## Approach

The orchestrator first adds the shared types, so chunks A and B run in
parallel against a fixed contract: optional `SessionMeta.machineId` and
`machineName`, `SessionsQuery.machine`, `AnalyticsDateRangeQuery.machine`,
`MachineInfo { id, name, isLocal }`, `MachinesResponse = MachineInfo[]`, and
the client method `listMachines(): Promise<MachineInfo[]>`. Both fields stay
optional so no existing fixture or mock changes.

### Chunk A — server (wave 1)

The machine-name map beside `refreshMachines`; `rowToSessionMeta` maps
the two fields; the `machine` filter
on `/api/sessions` (the same predicate in the count query); `machine` on
`AnalyticsScope` handled in `scopeFilters` and passed through by every
analytics route; `GET /api/machines`.

- Tier: complex (Jev 0.96). Depends on: shared types.
- Acceptance, with a local and a mirrored machine (`test/mirror-fixture.ts`)
  whose sessions differ in model and cost, one with a subagent:
  - `/api/sessions?machine=` narrows the list and `X-Total-Count`;
  - the list, the detail route, and a Live session carry the right
    `machineId`/`machineName`;
  - renaming the local machine and rewriting the mirror's `machine.json`
    show after one idle pass, with no reindex;
  - a session id present locally and in the mirror is listed only under the
    local machine and excluded from the remote filter's list and total;
  - `/api/machines` lists both, local first, before the first indexer pass
    of a fresh process; a mirror with a torn `machine.json` keeps its last
    name;
  - a fitness test walks every registered `/api/analytics*` route and fails
    for one it does not list: for each, filtering on the mirror machine
    returns only the mirror fixture's values and differs from the unfiltered
    result;
  - an unknown id, `' OR 1=1 --`, and a repeated `machine` param return
    empty results, not an error, and leave the unfiltered total unchanged;
    an empty `machine` returns the unfiltered results.

### Chunk B — web (wave 1)

`listMachines()` and the `machine` param in the API client; `MachineBadge`
(copying `AgentBadge`/`LocalBadge`); the badge in `SessionList` rows and the
`SessionPage` header; the machine filter in `SessionList` (copying the
agent filter, shown with more than one machine).

- Tier: simple (Jev 0.80). Depends on: shared types.
- Acceptance: `npm run build` and `npm run typecheck` pass.

### Chunk C — screenshots (orchestrator, wave 2)

Against a sandboxed server (the `verify` skill) with one Claude Code
fixture, then with a second machine seeded as `mirror/<id>/machine.json` plus
a transcript in the sandbox state dir: Playwright screenshots of the session
list and header show the badge and the filter with two machines and neither
with one.

## Files affected

- `packages/shared/src/api.ts`
- `packages/server/src/routes/sessions.ts`, `routes/machines.ts` (new),
  `routes/index.ts`, `data/index.ts` (the name map),
  `data/analytics-scope.ts`, `routes/analytics*.ts`
- `packages/web/src/api/client.ts`, `api/useMachines.ts` (new),
  `components/MachineBadge.tsx` (new),
  `components/index.ts`, `pages/browse/SessionList.tsx`,
  `pages/session/SessionPage.tsx`, CSS next to the agent chip
- `packages/server/test/machine-filter.integration.test.ts` (new)
- `docs/plans/README.md`

## Testing

`npm test`, `npm run typecheck`, `npm run build`; Playwright screenshots of
the session list and header with one and with two machines.

## Risks / open questions

- The analytics routes alias their tables differently; the fitness test is
  what keeps a route, present or future, from ignoring the filter.
- The machine filter lists every known machine, not only those with sessions
  in the project (the agent and surface filters list the project's own), so a
  button can return an empty list. A per-project machine breakdown on
  `ProjectMeta` would fix it; left for a follow-up.
- Perf gate: nothing is added to the indexer pass or the snapshot refresh
  beyond one selected column. The `IN (subquery)` on events-only routes runs
  only when `machine` is set.
