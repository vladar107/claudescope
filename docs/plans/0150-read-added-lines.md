# 0150 — Read only the added lines of a Claude Code transcript

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/229

## Context

A changed Claude Code transcript is read four times in full, however little was
added (plan [0145](./0145-oom-refresh-cpu-and-rewrite.md), fixes 7 and 6). The
prototype read only the added lines, but it kept its position in memory, checked
only the last 4 KB before it, and broke on a changed rate, on a title of a
shadowed copy and on the test that counts projections.

## Goal

A transcript that only grew is read from where the last load ended, also after a
restart. A new or rewritten one is read once instead of four times. After any
sequence of passes the index tables equal those of a full rebuild.

## Decisions

- **The position is a checksum of every byte before it** — the prototype's 4 KB
  check misses an earlier line that was replaced by one of the same length. A
  CRC-32 of the whole prefix reads the file once in 1 MB pieces: about 10 ms for
  10 MB and 0.8 s for 749 MB. CRC-32 continues from a stored value, so the
  checksum of the grown file needs no second read.
- **Adding lines only adds events. Everything else is a full read** — a title or
  PR link that differs from the stored one, a compaction mark, a session that
  another machine also has, changed rates, or an unfinished last line that is
  already valid JSON. The rows of these depend on earlier lines. Real transcripts
  repeat the same title 100 times for each change, so an equal one is not a
  reason to read in full.
- **A changed rate means a full read** — otherwise one file would mix rates, which
  no rebuild gives. The check covers the whole pricing config, because the cost
  expression does not name the rates of exact models. Rates change at most once a day.
- **The position belongs to a `files` row** — it stores that row's time and size
  and the number of events of the file, and counts only while they match. An
  older version of the app or a released shadowed copy changes one of them, and
  then the file is read in full. So is a file whose rows an upgrade marked as
  outdated. It is deleted before the rows change and written after them,
  because there is no transaction. All positions of a pass are written in one
  statement, as a statement per file slowed down a first index.
- **Its table is outside `SCHEMA_DDL`** — a change there makes an upgrade read
  every transcript again.
- **No position after a full read of a last line without a newline, or of a file
  with a session left to another machine's copy** — the next change would double
  the line, or miss the session when it comes back.
- **A file that changed during a full read gets no position** — DuckDB and the
  checksum could have seen different lines. The next change reads it in full.
- **The added lines go to DuckDB through a file in the normalize cache** —
  `read_ndjson` cannot start at an offset. The file is deleted after the load, and
  the sweep of that cache deletes one that a crash left.
- **Images are cut from 100 base64 characters on, not 1,000** — the longer minimum
  made the pattern slow to compile, once per thread and file: 9 ms instead of
  4.5 ms to read a small transcript. No indexed column holds a `data` value.
- **Claude Code only** — the rows of the other connectors depend on records
  elsewhere in the file.

## Approach

1. `AgentConnector.transcriptSql` reads the columns of all projections once, and
   `eventsProjectionSql` and `auxProjections` take the staged table.
2. `loadFile` stages through it; `loadAddedLines` stages the added lines, returns
   null on doubt, and otherwise only inserts events.
3. `data/indexing/read-position.ts` reads the file, checks the prefix, and keeps
   the position.
4. `doReindex` tries the added lines first and falls back to `loadFile`.

## Files affected

- `packages/server/src/data/indexing/{read-position,load-file,index}.ts`
- `packages/server/src/connectors/{types,ndjson-cache,claude-code/claude-code}.ts`
- `packages/server/src/db/{schema,duckdb}.ts` — the `read_positions` table
- `CLAUDE.md` — one gotcha

## Testing

Integration tests compare every index table with a fresh build after appended
lines, a truncated file, a rewritten file, a restart between two changes and a
shadowed copy. `npm test`, `npm run typecheck`, and `growing_session_refresh`
before and after.

## Results

`growing_session_refresh` on a copy of this machine's transcripts (1,024 files).
Median of 8 and 4 steps. Other work ran on the machine, so the times are higher
than in plan 0145:

| One refresh | Before | After |
| --- | --- | --- |
| Transcript of 10.2 MB, elapsed | 2,148 ms | 537 ms |
| Transcript of 10.2 MB, CPU | 2,727 ms | 972 ms |
| Transcript of 749 MB, elapsed | 10,845 ms | 1,517 ms |
| Transcript of 749 MB, CPU | 21,032 ms | 1,971 ms |

About 1 s of the 749 MB refresh is the checksum of the whole file. The shorter
image pattern came after this measurement.

A first index of the generated corpus (64 small files) takes 5.8 s, as before,
and 7% less CPU.

A full read of the 749 MB transcript, in a pass that also reads a 37 MB one, took
34.9 and 16.8 s before and 15.7 and 9.1 s after. Peak process memory was 2.1 to
2.4 GB in both.

## Risks / open questions

- A rewritten file taken for an appended one gives missing or duplicated events.
  The index stays rebuildable.
- A file that holds only the title of a session whose events are all in another
  file: loading that other file deletes the title, and it came back with the next
  change of the first file. Now it comes back when the title is written again.
- An older version of the app that stops between deleting a file's title and its
  events leaves a position that still matches. The title is then missing until it
  is written again.
