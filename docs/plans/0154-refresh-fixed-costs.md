# 0154 — Cut the refresh steps that cost the same however little changed

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/239

## Context

Plan [0152](./0152-daemon-refresh-profile.md) found three steps of a refresh
whose cost does not depend on what changed: looking for changes, the edit
signatures and the pricing table. The first one also runs in every refresh that
finds nothing, every 15 s by default.

## Goal

The same index for less work in each of the three steps.

## Measurements

A copy of this machine's transcripts and its mirrors: 3,038 files, 452,000
events. Main and the change ran in turn, twice each, at a load of 8 to 11: the
machine was never quite idle, but the two rounds differ by 6 ms at most. Medians
of the slower round.

| | Main | This change |
| --- | --- | --- |
| Refresh that finds nothing | 126 ms | 61 ms |
| … finding the transcripts | 98 ms | 40 ms |
| … pruning the normalize cache | 9 ms | 2 ms |
| Refresh after 20 added lines, 9.9 MB transcript | 439 ms | 333 ms |
| … edit signatures | 24 ms | 14 ms |
| … statements outside the named steps, with the pricing table | 59 ms | 36 ms |

At a load of 22 to 27 a refresh that finds nothing took 868 ms on main and
251 ms with the change.

Most of the scan was reading directories: about 55 µs for each of 700, against
5 µs to ask one for its time.

## Decisions

- **Remember what a directory holds until its time changes.** Every transcript
  still gets its `stat`, as growth does not change the directory.
- **The change time (`ctime`), not `mtime`.** `rsync -t` and unpacking set
  `mtime` back. The device and inode are compared too, for a directory that was
  replaced.
- **A directory that changed less than 10 s before it was read is read again.**
  A second change in the same clock tick would leave its time as it was.
- **Every directory is read again after 10 minutes**, for a file system that
  does not keep the time of a directory.
- **Only for Claude Code.** The other agents took 5 ms together here.
- **No file watcher.** It behaves differently on each system and needs the scan
  as a fallback anyway.
- **The `files` rows are still read in every refresh** (11 ms). A copy in memory
  would have to follow every write to that table.
- **The signature query finds its rows first and reads their columns by
  `rowid`.** Two queries joined by `UNION ALL` were as fast for one session, but
  took 277 ms instead of 78 for 200 sessions.
- **The pricing table is written once per connection and set of rates.**
  `loadPricing` returns the same object until a file changes, so comparing the
  object is enough. A failed write is forgotten, and so is done again.

## Files affected

- `packages/server/src/connectors/claude-code/discover.ts`: new, the walk.
- `packages/server/src/connectors/ndjson-cache.ts`: no hashing of paths for an
  agent without cached files.
- `packages/server/src/data/indexing/file-edits.ts`: the query.
- `packages/server/src/data/indexing/cost-sql.ts`: skips the write.

## Testing

`npm test` and `npm run typecheck`. The benchmark is
`packages/server/perf/run.ts --corpus`.

## Risks / open questions

- On a file system that does not keep directory times, a new transcript can
  appear up to 10 minutes late.
