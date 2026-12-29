# 0152 — Real refreshes of the daemon, and why its index file grows

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/231

## Context

Plan [0145](./0145-oom-refresh-cpu-and-rewrite.md) left two questions open. The
daemon's refreshes were slower than the benchmark, and its index file was five
times the size of a fresh one. All of its log lines come from release 0.34.0,
which has none of the fixes of 0145 to 0150.

## Goal

An explanation of both with numbers, fixes as separate cards, and a log line
that answers the first question from now on.

## Answers

- **The index file grows because of a DuckDB bug, and main no longer triggers
  it.** Each rebuild of the `fts` search index left 35 blocks (9 MB) that no
  table owns and that DuckDB never uses again. 0.34.0 rebuilds that index in up
  to one refresh a minute. Since 0148 nothing on main does.
- **An upgrade does not give the space back.** An index of 1,549 MB, opened with
  main, stays at 1,549 MB. A copy of it into a new file has 161 MB and takes
  7.5 s.
- **The size costs a refresh no extra CPU.** The checkpoint is 0.1 s slower. Any
  other difference was too small to separate from the load.
- **The slow refreshes were search index rebuilds on a busy machine.** Every
  refresh over 30 s ran at a load of 8 or more on 8 threads, or read four or
  more files.
- **There were fewer of them than the log showed.** A refresh longer than the
  interval wrote one line for each timer tick that waited for it. In the log up
  to the time of 0145, 169 slow lines are 48 refreshes, 6% instead of 18%.
- **On main a real refresh takes about a second**, and 10 s at the worst load
  that was seen. See "Main on live
  transcripts".

## Why the file grows

The daemon's index had 5,832 used blocks of 256 KB. Dropping every table and
index of a copy freed 742 of them. The other 5,090 blocks, 1.3 GB, belong to
nothing.

`ALTER TABLE … DROP COLUMN` causes it. When the table is dropped later, the
blocks of its other columns stay marked as used. `create_fts_index` drops the
column `term` of its `terms` table each time. Smallest case, repeated with a
checkpoint after each round:

```sql
CREATE TABLE t AS SELECT md5(i::VARCHAR) a, i b FROM range(300000) r(i);
ALTER TABLE t DROP COLUMN a;
DROP TABLE t;
```

| Used blocks after 1, 4 and 7 rounds | 1.5.3 (ours) | 1.5.6 | 2.0.1 |
| --- | --- | --- | --- |
| Drop a column | 2, 5, 8 | 2, 5, 8 | 3, 3, 3 |
| Add a column, update it, drop another one | 6, 18, 30 | 6, 18, 30 | 7, 7, 7 |
| Add a column and update it | 13, 13, 13 | 13, 46, 79 | 10, 10, 10 |

- **0.34.0 in a replay:** 2 more unowned blocks in each of 14 refreshes of a
  small corpus, with a rebuild in each.
- **The live daemon:** 178 more used blocks in 35 minutes, which is 5 rebuilds.
- **Main:** none. A first index of 3,018 files and 16 refreshes left 2 blocks
  when all tables were dropped, and an empty database has 1.
- **The rebuilds were more than the log shows.** 5,090 blocks are about 145
  rebuilds, and the log has 71 refreshes since that index was made. A refresh
  after a sync download was never logged. One of them was seen: the file changed
  at 20:22 with no line in the log.

Dead rows are a small part: 72,000 of 521,000 in `events`, and 129,000 of
129,666 in `sessions`, 8 MB. DuckDB does not remove them because the tables have
indexes.

## Does the size slow a refresh?

0.34.0's own statements on the grown index and on its compacted copy, in the
order grown, compact, compact, grown, twice in each run, at a load of 16 to 21:

| Step | 1,549 MB | 161 MB |
| --- | --- | --- |
| Usage election | 546 to 827 ms | 524 to 848 ms |
| `sessions` rebuild | 1,064 to 1,137 ms | 909 to 1,159 ms |
| Checkpoint | 172 to 260 ms | 95 to 121 ms |
| Search index rebuild | 15.4 to 18.9 s | 14.1 to 16.1 s |

The rebuild is about 90% of the time. It was 1.8 s slower on average on the
grown file, with ranges that overlap. The CPU time was the same: 33.6 s for all
steps on the grown file and 34.2 s on the compacted one. So the grown file gives
DuckDB no more work, and the rest is probably the load.

## What the slow refreshes were

836 refreshes, the whole daemon log up to the evening, joined with the load history of the machine.
Median seconds, with the 90th percentile and the number of refreshes. "Rebuild"
means that at least a minute had passed since the last one, so the search index
was rebuilt too.

| Load | 1 file, no rebuild | 1 file, rebuild | 4 to 7 files, rebuild |
| --- | --- | --- | --- |
| under 4 | 1.0 (1.7, n=67) | 6.7 (7.6, n=96) | 10.3 (21.8, n=7) |
| 4 to 8 | 1.1 (3.5, n=39) | 7.2 (13.7, n=18) | 16.7 (24.0, n=8) |
| 8 to 16 | 2.7 (7.0, n=15) | 5.9 (11.5, n=11) | 23.7 (44.9, n=11) |
| over 16 | 2.1 (6.6, n=63) | 6.3 (64.0, n=28) | 19.5 (47.8, n=34) |

54 refreshes took over 30 s. 51 of them ran at a load of 8 or more, and the
other 3 read four or more files. The longest one, 111 s for 8 files, ran while
the load reached 146.

## Main on live transcripts

A second daemon ran for 11 minutes with this change, every 15 s, on the
transcripts that the agents on this machine were writing and on a compacted copy
of the daemon's index. It logged 36 refreshes that read 71 files:

| Load | Refreshes | Elapsed, median | Elapsed, longest | CPU, median |
| --- | --- | --- | --- | --- |
| under 16 | 7 | 0.9 s | 2.5 s | 2.0 s |
| 16 to 50 | 6 | 3.7 s | 3.9 s | 2.2 s |
| 50 to 307 | 23 | 5.2 s | 10.0 s | 1.9 s |

- **The work is the same at every load.** Only the waiting grows, so the slow
  ones are explained by the load alone.
- **0.34.0 for comparison:** 31 to 38 s of CPU for a refresh with a rebuild, and
  6.7 s at a load under 4.
- **Phases at a load under 16:** sessions 304 ms, load 248, scan 229, search 97,
  usage 94, edits 45.
- **None of them derived all sessions again**, and the index grew by 2 MB.

## Decisions

- **One log line for each refresh, written where the refresh runs.** The timer
  logged it before, so refreshes started by a sync download were missing and a
  shared one was logged several times.
- **The line has the phases, the CPU time, the load and the index size.** CPU
  far below the elapsed time means that the refresh waited. The size shows
  growth without opening the index.
- **Only refreshes that end write the line.** One that throws is logged as an
  error by its caller, as before.
- **Phases, not statements.** Timing each statement needs a patched connection,
  as in `perf/sql-timing.ts`. The phases name the step, and the benchmark can
  then time its statements.
- **No compaction in this change.** It replaces the user's index file, so it
  gets its own card and review.

## Follow-up cards

1. CLA-84: compact the index once after the upgrade from 0.34.0. 1,599 MB become
   161 MB in 8 s.
2. CLA-85: three steps that cost the same however little changed: the edit
   signatures (244 ms for a 10 MB transcript), looking for changes (240 ms) and
   writing the pricing table (40 ms).

Not worth a card: a sync download starts a second refresh in the same interval.
At 0.34.0's cost that doubled the work, and on main it costs 2 s of CPU.

## Files affected

- `packages/server/src/data/indexing/pass-profile.ts`: new, the timer.
- `packages/server/src/data/indexing/index.ts`: ends a phase after each step and
  reports the refresh.
- `packages/server/src/indexer-lifecycle.ts`: writes the line.
- `CLAUDE.md`: one gotcha about the DuckDB bug.

## Testing

`indexer-lifecycle.integration.test.ts` checks that shared refreshes give one
line, that refreshes without a timer are logged, that idle ones are not, and
that a failed file gives a warning.

## Risks / open questions

- One machine, and nearly only Claude Code transcripts.
- The load comes from a sample a minute, and a refresh counts with the highest
  one during it. Whether a refresh rebuilt the search index is derived from the
  times in the log.
- No report of the bug was found in DuckDB's issue tracker. It has not been
  reported from here.
