# 0169 — Repeat a secret scan that missed unreadable output

- **Status:** done
- **Date:** 2026-12-31
- **PR:** [#274](https://github.com/vladar107/claudescope/pull/274)

## Context

A scan reads the normalize cache of a session, and has it written again when it is
missing or holds old scan texts. If a FreeHand output could not be read at that moment,
the cache lacked its text, the findings in it were deleted, and the session counted as
scanned. Every new `SCAN_REVISION` rescans all sessions, so each one could cause this.

## Goal

The findings are complete once the output can be read, also after a restart and without a
change of the journal. Until then a rescan loses no earlier finding.

## Decisions

- **Only the scan is repeated, the transcript is not marked outdated** — its rows are still
  complete. An outdated transcript is loaded again after a restart, and while the output
  cannot be read, that load would take the text out of the index.
- **An incomplete cache carries no scan revision** — so it never counts as ready, also after
  a crash or a restart.
- **An incomplete rescan only adds findings, and the session stays unscanned** — the page then
  says that the scan is not complete. After an incomplete load it says so too, but the
  findings follow the rows, which lack the text until the next load.
- **It waits like an incomplete load** ([0168](./0168-unreadable-tool-output.md)) — until one
  of the files can be read, or with growing delays after another read error.
- **No `SCAN_REVISION` bump** — the texts do not change. Findings that an earlier rescan lost
  come back with the next bump.

## Approach

1. `prepare` of FreeHand tells the cache whether its rows are complete.
2. `scanFile` returns the files that `prepare` could not read.
3. The indexer keeps such a file unscanned and holds it back while nothing changed.

## Testing

Integration tests with an unreadable output during a rescan, before and after a restart.
