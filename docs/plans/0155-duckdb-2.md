# 0155 — Update DuckDB from 1.5.3 to 2.0.1

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/240

## Context

DuckDB 1.5.3 loses file space when a table with a dropped column is dropped
(plan [0152](./0152-daemon-refresh-profile.md)). Main no longer does that, and
plan [0153](./0153-compact-leaked-index.md) gives the lost space back. 2.0.1 does
not have the bug.

## Goal

The app runs on DuckDB 2.0.x with the same data and the same search scores, and
an existing index stays in use.

## Decisions

- **The version range is `~2.0.1-r.2`.** DuckDB 2.1 stops supporting Intel Macs
  (plan 0145). 1.5.6 still has the bug, and also loses space when an added column
  is updated.
- **A search that needs every word skips stop words**, like every other search.
  `match_bm25` of 2.0.1 does the same, so the two agree without an exception.
- **A transcript dated before 1970 is read on Windows too.** 1.5.3 failed there
  with an error that made the database unusable until a restart. 2.0.1 converts
  the time in another way, so the check in `sqlPath` is gone.
- **The slower indexing is accepted.** Most of it is the time DuckDB takes to
  parse and plan a large statement. A rewrite of the slowest query was tried and
  dropped: it saved 0.6 s of the 3 s on 2.0.1 and nothing on 1.5.3.

## Approach

1. Update the package, the lock file and the Nix dependency hash.
2. Move the lambdas to the new syntax, because 2.0 rejects `x -> …`.
3. Remove what only 1.5.3 needed.
4. Compare the index, the speed and the memory use with 1.5.3.

## Files affected

- `packages/server/package.json`, `package-lock.json`, `flake.nix`: the version
  and the hash.
- `packages/server/src/connectors/claude-code/claude-code.ts`,
  `packages/server/src/data/sessions/subagent-summaries.ts`: lambda syntax.
- `packages/server/src/db/search-index.ts`,
  `packages/server/src/data/sessions/search.ts`: stop words.
- `packages/server/src/db/duckdb.ts`: no check for files dated before 1970.
- `CLAUDE.md`, `SECURITY.md`: the download size and the changed rules.

## Testing

`npm run bench` with `--runs 3 --scale 2`, two runs of each version in turn, on
macOS arm64:

| | 1.5.3 | 2.0.1 |
| --- | --- | --- |
| Cold index | 4.1 s | 5.8 s |
| Refresh of a growing session | 67 ms | 89 ms |
| Refresh without a change, per batch | 131 ms | 132 ms |
| Search, median | 12.3 ms | 10.0 ms |
| Analytics by day, per batch | 51 ms | 41 ms |

On real transcripts, 314 indexed files, the first index takes 21.8 s instead of
18.8 s. The peak memory with four transcripts of 3.5 GB together is 2.3 GB on
2.0.1 and 2.3 to 2.5 GB on 1.5.3.

- Every table of the index of these files is the same as with 1.5.3, except the
  machine id and the time of indexing.
- The search scores are equal to `match_bm25` of 2.0.1 for 160 queries.
- An index that 0.34.0 built opens without reading a file again.
- 0.34.0 opened on an index that 2.0.1 created: it builds the index again and
  shows the same sessions.
- The integration tests cover the files dated before 1970. Only the Windows run
  in CI proves that part.

## Risks / open questions

- The performance check in CI fails, because the cold index is more than 10%
  slower.
- The first start downloads the extensions again, 50 MB instead of 30 MB.
- 0.34.0 cannot read an index file that 2.0.1 created, which includes every index
  that plan 0153 compacts at its first start on 2.0.1. It discards the file and
  builds the index again.
