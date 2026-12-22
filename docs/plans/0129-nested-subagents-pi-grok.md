# 0129 — Nested subagents for pi and Grok

- **Status:** done
- **Date:** 2026-12-22
- **PR:** [#185](https://github.com/vladar107/claudescope/pull/185)

## Context

pi and Grok re-key a subagent run one hop, to its immediate parent. A run
spawned by another subagent is therefore indexed under the id of a run that is
itself re-keyed, and shows up as its own top-level session. The other
connectors already resolve the root ([0084](./0084-nested-subagents.md)).

## Goal

Runs at any depth index under the root session (`is_sidechain`) and carry the
`parentAgentId` of the run that spawned them.

## Decisions

- **pi: follow the path upward** — `pi-subagents` (0.91.0 source) puts a
  session's runs in `<its file without .jsonl>/<runId>/run-N/session.jsonl` at
  every level, so a nested run is
  `…/<runId>/run-N/session/<nestedRunId>/run-M/session.jsonl`. The existing
  one-hop path rule repeats until no parent file exists; each hop shortens the
  path, so there is no cycle. `details.runId` keeps the same shape.
- **Grok: follow the `subagents/<child-id>/meta.json` chain** — a cycle leaves
  its members standalone, as opencode does.
- **The parent comes from the file layout, not from matching** — it is known
  even for a run whose spawning call has no result yet. The shared parser now
  keeps a known parent when no spawning call matches (open, parallel and async
  pi calls), so the Live tree is right while a run is in flight. The run stays
  unlinked from a call. This applies to every connector that names a parent.
- **An unindexed root promotes only the topmost runs** — with nesting, making
  every file "main" would flatten the grandchildren into the main thread.
- **Schema version 40** — existing indexes hold the old session ids.

## Approach

1. Add root resolution to both normalizers and derive `session_id` and
   `is_sidechain` from it.
2. Collect run metadata recursively in both `loadSession` functions and set
   `parentAgentId`.
3. Bump `SCHEMA_VERSION`, update the CLAUDE.md gotcha.

## Files affected

- `packages/server/src/connectors/pi/{normalize,pi}.ts`
- `packages/server/src/connectors/grok/{normalize,grok}.ts`
- `packages/server/src/data/parser.ts` — keep a known parent without a match.
- `packages/server/src/db/schema.ts` — v40.
- `packages/server/test/{pi,grok}.integration.test.ts`, `parser.test.ts` — nested fixtures, a
  Grok cycle.
- `CLAUDE.md` — nested subagents gotcha.

## Testing

`npm test`, `npm run typecheck`, and a sandboxed run with three-level pi and Grok
fixtures checked in the API and the Live tab.

## Risks / open questions

- No nested pi or Grok run was available locally: the pi layout comes from the
  extension's source, and the Grok one assumes a nested spawn writes the same
  `meta.json` as a first-level spawn.
- A Grok child that runs in another working directory lives in another
  `<encoded-cwd>` folder and is still not linked.
