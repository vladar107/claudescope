# 0185 — Halve the time of the tests in CI

- **Status:** done
- **Date:** 2027-01-02
- **PR:** [#299](https://github.com/vladar107/claudescope/pull/299)

## Context

`npm test` took 8 to 12 minutes on every CI runner, longer than the performance job. 30 of the 235
test files took 80% of it. All of them build an index many times.

## Goal

The test step takes at most half as long, and the suite still finds every bug it found before.

## Decisions

- **Temporary files go to a fast disk in CI** — the tests commit thousands of small writes to DuckDB.
  `/dev/shm` on Linux saves 15%. `RUNNER_TEMP` on Windows is not on the system disk and, with the next
  point, saves more than half.
- **One worker for each core in CI** — Vitest leaves a core free, but its main process is idle during
  a run.
- **Two runners for Linux, three for Windows** — the file that took longest is split in two, or it
  would decide how long its runner takes.
- **The cost formula names the rates once** — DuckDB spends most of an indexing statement on planning
  it, and the five token counts each repeated the lookup by provider, model and family. This also makes
  the real index a little faster. The costs are the same.
- **A case goes only when another test reaches the same branch** — mostly combinations of parameters
  that the code does not look at together, and the same index built again for each assertion.
- **Rejected: fewer operating systems or Node versions for the slow tests** — it hides the time and
  loses coverage.
- **Rejected: DuckDB with one thread in the tests** — 6% on Linux and 15% on Windows, but every test
  file would have to load DuckDB to set it.
- **Rejected: one pass for many stopped loads in `read-added-lines`** — it took as long, and no longer
  stopped the first pass after a start.

## Files affected

- `.github/workflows/build-test.yml`, `ci.yml` — disk, workers and shards.
- `packages/server/src/data/indexing/cost-sql.ts` — the cost formula.
- `packages/server/test/` — removed and merged cases; `read-added-lines-stops.integration.test.ts` and
  its fixture are the split.

## Testing

The old and new cost formulas gave the same result for 3.8 million combinations of rates, models,
providers and token counts. A reviewer checked each removed case against the source.

| Test step | Before | After |
| --------- | ------ | ----- |
| Linux     | 8–12 min | 3–3.5 min |
| Windows   | 8–11 min | 2.5–5.5 min |
