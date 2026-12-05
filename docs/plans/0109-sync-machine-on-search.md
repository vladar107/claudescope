# 0109 — Sync: machine on search results

- **Status:** done
- **Date:** 2026-12-05
- **PR:** [#154](https://github.com/vladar107/claudescope/pull/154)

## Context

Since #151 (plan 0106) every `SessionMeta` carries `machineId` and
`machineName`, and `/api/sessions` plus the analytics routes take a `machine`
filter. Search was left out: a `SearchResult` from a mirrored session looks
local, and `GET /api/search` cannot be narrowed to one machine. Kaneo CLA-25,
part of CLA-6.

## Goal

Every transcript hit of `GET /api/search` carries its session's machine id
and name, `GET /api/search` takes a `machine` filter, and the Search page
shows a machine badge on each session group, plus a machine filter, once more
than one machine is known.

## Decisions

- **Same shape and source as `SessionMeta`.** `SearchResult` gains optional
  `machineId` and `machineName`. `SESSION_COLUMNS` in `routes/search.ts` selects
  `s.machine_id`. `sessionFields` reads the name from `getKnownMachines()`, the
  in-memory map `rowToSessionMeta` uses, so a rename shows without a reindex
  and no SQL join is added.
- **The filter reuses `machineFilter`** from `data/analytics-scope.ts` in
  both transcript queries: on the projected `machine_id` in the BM25 query,
  whose filters apply to the outer `SELECT`, and on `s.machine_id` in the
  literal one. That helper already validates the raw value: an unknown id or
  a repeated param matches nothing, an empty one means no filter, and the
  value reaches SQL only through `sqlString`. Shadowing keeps one machine's
  copy of a session, so a session indexed on two machines is found only under
  the winner.
- **Memory hits follow the filter.** Memory is read live from this machine's
  home dirs, so it belongs to the local machine. A `machine` that is set and
  is anything but `localMachine().id` (an unknown id or a repeated param
  included) returns no memory hits, in `scope=all` and `scope=memory`, so a
  remote-only search never shows local memory. Rejected: ignoring the filter
  for memory, which would mix the local machine's facts into another
  machine's results.
- **Web:** a `machine` URL param, a machine `<select>` among the existing
  Search page selects, and a `MachineBadge` in each session group's header.
  Both appear only while `useMachines()` returns more than one machine, as on
  the session list. A selected machine that leaves a loaded, non-empty list
  clears the param, as `SessionList` does. Unlike `SessionList`, the machine
  lives in the URL, so a `?machine=` the list does not hold (not loaded yet,
  or the fetch failed) keeps the select visible with that machine selected,
  so the filter is never active and hidden.
- **Out of scope:** `claudescope search --machine` and a `machine` input on
  the MCP `search_transcripts` tool. `SearchQuery.machine` makes them a
  pass-through for a follow-up card.

## Approach

One chunk, done by the orchestrator. Like 0107, this is an S change across
tightly coupled files, too small to split between workers.

1. `shared/api.ts`: `SearchResult.machineId`/`machineName`, `SearchQuery.machine`.
2. `routes/search.ts`: the column, the name lookup, the filter in both
   transcript queries, and the memory rule.
3. `web/api/client.ts`: `machine` on `search()`.
4. `web/pages/search/SearchPage.tsx`: the param, the select, the badge.

## Files affected

- `packages/shared/src/api.ts`
- `packages/server/src/routes/search.ts`
- `packages/web/src/api/client.ts`
- `packages/web/src/pages/search/SearchPage.tsx`
- `packages/server/test/machine-filter.integration.test.ts`
- `docs/plans/README.md`

## Testing

Extend `machine-filter.integration.test.ts`, which already indexes a local
machine and two mirrors, one session id on both the local machine and a
mirror, plus a mirrored subagent run. A memory fact is added to the sandboxed
Claude Code projects dir.

- BM25 and literal hits carry the same machine id and name as the session
  list reports for their session, so the test does not depend on the rename
  tests' order.
- A hit on a mirrored subagent row carries its root session's machine.
- `machine=<mirror id>` returns only that mirror's hits, in both modes; the
  shared session id is found only under the local machine.
- An unknown id, `' OR 1=1 --`, and a repeated `machine` param return no
  session hits and no error; an empty one returns the unfiltered hits.
- With `scope=all` and `scope=memory`, the memory fact is present without a
  filter and for the local id, and dropped for a mirror's id, an unknown id,
  and a repeated param.

Each assertion is broken on purpose once (drop either transcript filter, the
name lookup, the memory rule) to confirm it fails. Then `npm test`,
`npm run typecheck`, `npm run build`, markdownlint on the changed `.md` files,
and Playwright screenshots of the Search page against a sandboxed server:
with one machine, no badge and no select; with a second machine seeded under
`mirror/<id>/`, a badge per session card and the select; with
`?machine=<mirror id>` loaded directly, only the mirror's card.

## Risks / open questions

- Plan critique (advisor): no critical findings. Folded in: the BM25 column
  wording, a memory fixture so the memory assertions are not vacuous, the
  memory rule for unusable params, an order-independent name check, the
  subagent-row case, and stated screenshot expectations. `docs/` and the
  README do not document `/api/search` params, so no doc changes.
- Follow-up, not filed by this run: `claudescope search --machine` and
  `machine` on the MCP `search_transcripts` tool.
- Final review (two advisor reviewers, one against the spec and one against
  the code standards): no critical or warning findings. Fixed: a URL machine
  the list does not hold kept filtering with no visible select, the
  `sessionFields` type, test labels, and plan wording. Kept as is:
  `SearchQuery.machine`, which documents the API query and is what the
  CLI/MCP follow-up passes through, and no hint for "memory only" on another
  machine, which returns nothing by the memory rule above.
- The machine select lists every known machine, including ones with no hits
  for the query, the same trade-off as the session list's filter (0106).
