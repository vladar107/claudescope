# 0110 — Sync: per-project machine filter

- **Status:** done
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/156>

## Context

Follow-up from the risks of [plan 0106](./0106-sync-machine-on-sessions.md)
(Kaneo CLA-26). The Machine filter on a project's session list shows every
known machine (`GET /api/machines`), so in a project whose sessions all come
from one machine a button returns an empty list. The agent and surface
filters list only the project's own values, with counts.

## Goal

`ProjectMeta` carries a per-machine session count, and the session list
builds its Machine filter from it: shown only when the project spans two or
more machines, each button with its count.

## Decisions

- **`ProjectMeta.machines: MachineBreakdown[]`**, always an array like
  `surfaces`: `{ machineId, machineName?, sessionCount }`, grouped from
  `sessions.machine_id`. The name comes from the indexer's machines map
  (`getKnownMachines`), as `SessionMeta.machineName` does, so the filter and
  the row badges agree and no SQL join on `machines` is added.
- **Order is the one of `GET /api/machines`**: local first, then by name.
  Rejected: count desc like surfaces, which reorders the buttons from one
  project to the next.
- **Shadowed copies are not counted**: `sessions` holds one copy per session
  id, so a session found on two machines counts under the winner only.
- **Row badges keep the global rule** (shown once 2+ machines are known):
  they tell where a session ran even in a single-machine project. Only the
  filter moves to the project's list. A selected machine that is not in the
  project's list resets the filter, as the surface filter does.

## Approach

1. Shared type `MachineBreakdown` and `ProjectMeta.machines`.
2. `/api/projects`: one grouped query on `sessions`, named from the map.
3. `SessionList`: the filter reads `project.machines` and shows counts.

## Files affected

- `packages/shared/src/api.ts`
- `packages/server/src/routes/projects.ts`
- `packages/web/src/pages/browse/SessionList.tsx`
- `packages/server/test/machine-filter.integration.test.ts`,
  `packages/server/test/resolve.test.ts` (fixture field)

## Testing

`npm test`, `npm run typecheck`, `npm run build`. The machine-filter
integration test checks the breakdown (local, mirror, and a session
shadowed across machines). Playwright against a sandboxed server: a
two-machine project shows the filter with counts and narrows to one machine;
a single-machine project shows no filter while two machines are known.

## Risks / open questions

- The counts are project totals. With an agent or surface filter active, a
  machine button can still return an empty list, as the agent and surface
  buttons already can for each other. Left as is.
- The query runs once per `/api/projects` request, like the surface
  breakdown.
