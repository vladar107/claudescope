# 0120 — Shared test sandbox, per-connector signal fixtures, and cleanup

- **Status:** done
- **Date:** 2026-12-09
- **PR:** [#174](https://github.com/vladar107/claudescope/pull/174)

## Context

Adding the FreeHand connector touched 58 test files. Almost every one only
gained `process.env.FREEHAND_SESSIONS_DIR = join(work, 'freehand-empty')`: each
test file isolated itself from the real agent homes by pointing every source it
did not use at an empty placeholder. The three signal rule tests
(`connector-{error,skill,subagent}-signal.test.ts`) also held one fixture per
connector inline, so each new connector edited all three.

## Goal

A new connector adds one line to a shared sandbox and one fixture module, not a
line in every test file. Tests keep only the env their fixtures use.

## Decisions

- **A vitest `setupFiles` sandbox** (`test/sandbox-env.ts`) points every
  `sources` env var at its default path under a per-file throwaway home, plus
  `CLAUDESCOPE_HOME` and `REINDEX_INTERVAL_MS=0`. Laid out like a real home,
  so a harness home (`dirname` of its sessions dir) and the shared
  `~/.agents/skills` stay distinct per agent as in production.
- **The sandbox lists the env vars itself rather than importing `SETTING_DEFS`.**
  `config.ts` reads the env at import, so importing `src` from a setup file
  would freeze `CLAUDESCOPE_HOME` before a test can override it.
  `sandbox-env.test.ts` instead fails when a `sources` setting is missing, and
  when a test file assigns a source env var an `…empty…` path (directly, via a
  const, or in a loop) — a tripwire on the old pattern, not a proof.
- **`OPENCODE_DB_PATH` stays unset**: its default follows `OPENCODE_DATA_DIR`,
  which opencode tests move.
- **One fixture module per connector** (`test/connector-fixtures/<id>.ts`)
  exports `toolError`, `skillLoad` (with its `skillLoadShape`) and
  `subagentSpawn`; `index.ts` registers them. The signal tests derive their
  per-connector lists from the capability declarations instead of hardcoding
  ids. The sync tables (`mirror-fixture.ts`, `sync-upload-fixture.ts`) and the
  extension-secrets table stay where they are: they test features a connector
  may not have, and the sync ones are `Record<SyncedAgent, …>`, so the compiler
  asks for the entry. `extensions-secrets.test.ts` takes its env save/restore
  list from the sandbox.

## Approach

1. Add the sandbox setup file, register it in `vitest.config.ts`, and its rule test.
2. Strip the placeholder env lines (both the one-per-line and the loop form)
   and their comments from every test file.
3. Move the signal fixtures into `test/connector-fixtures/` and rewrite the
   three signal tests over `SIGNAL_FIXTURES`.
4. Update the connector checklist in `CONTRIBUTING.md` and the test convention
   in `CLAUDE.md`.

5. Clean up what a read-only audit (knip, then a grep per symbol) confirmed
   dead: the unused `CostBadge` and ~20 CSS selectors nothing renders, unused
   re-exports and shared types, the `packages/server/data` leftover, the
   test-only daemon re-export in `cli.ts`, `buildMatches`, stale and narrating
   comments, and `export` on ~50 symbols used only in their own file. Test
   helpers copied across files (`jsonl` ×43, `ts`, `at`, `a2ux`, `bumpMtime`,
   the sync wait helpers) move into `test/helpers.ts`. The unwired purge of
   sync uploads (`sync/purge.ts`) stays: it is a tested feature awaiting a
   route, not dead code.

## Files affected

- `vitest.config.ts` — `setupFiles`.
- `packages/server/test/sandbox-env.ts`, `sandbox-env.test.ts` — new.
- `packages/server/test/connector-fixtures/*` — new; fixtures moved from the
  three signal tests.
- `packages/server/test/connector-{error,skill,subagent}-signal.test.ts` —
  rewritten over the fixture registry.
- ~55 other test files — placeholder env lines removed; `skills-overview.test.ts`
  reads its harness homes from the sandbox.
- `CONTRIBUTING.md`, `CLAUDE.md` — connector checklist and test convention.

## Testing

`npm test` (132 files, 1600 tests), `npm run typecheck`, `npm run bundle` and
the web build pass. The error signal test fails when the FreeHand fixture's
exit code is changed to 0.

## Risks / open questions

- `scripts/screenshots.mjs` and `scripts/demo-seed.mjs` still set every source
  env var themselves; out of scope here.
