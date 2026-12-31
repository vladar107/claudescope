# 0168 — Complete FreeHand tool output once it can be read

- **Status:** done
- **Date:** 2026-12-31
- **PR:** [#270](https://github.com/vladar107/claudescope/pull/270)

## Context

FreeHand keeps tool output in files beside the journal. When one could not be read
while the journal was indexed, the load succeeded without its text. Nothing read the
file again until the journal changed, so an error kept only its status line.

## Goal

The text is complete again once the output can be read, also after a restart. A fork
is indexed while the output of its parent cannot be read.

## Decisions

- **The load succeeds and is repeated later** — failing it, as for `session.json`, would
  stop every fork of an unreadable parent.
- **`prepare` returns the files that it could not read** — discovery cannot see them
  without checking every output file in every pass.
- **The transcript stays outdated (`files.indexed_at` NULL)** — this state exists already,
  is stored, and has the file loaded again after a restart.
- **It waits until one of the files can be read** — a load in every pass would give the same
  rows. A read that fails although access is granted is repeated with the delays of a failed load.
- **No `indexRevision` bump** — the rows of readable sessions do not change.

## Approach

1. `freehand/normalize.ts` tells an absent output from an unreadable one.
2. `loadFile` passes the unread files on to the indexer.
3. The indexer keeps such a transcript outdated and holds it back while nothing changed.

## Testing

Integration tests with an unreadable output, its folder and a fork's parent, before and
after a restart.

## Risks / open questions

- Text that was lost before this change comes back only when the journal changes or the
  index is rebuilt.
