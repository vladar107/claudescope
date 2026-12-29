# 0153 — Give back the disk space that 0.34.0 lost in the index

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/236

## Context

Up to 0.34.0 every rebuild of the `fts` search index left 9 MB in the index file
that DuckDB never uses again (plan [0152](./0152-daemon-refresh-profile.md)).
Main no longer rebuilds that index, so the file stops growing, but an upgrade
keeps the lost space. The index on the machine of plan 0152 had 1.5 GB then and
3.8 GB a few hours later.

## Goal

The first start after the upgrade gives the space back, without reading a
transcript again, and no failure on the way costs the index.

## Decisions

- **The schema `fts_main_events` marks an index that lost space.** Only versions
  that leaked have it, and the copy does not. No new marker is needed.
- **The tables are copied into a new file, which then replaces the old one.**
  Neither a checkpoint nor a vacuum gives the space back.
- **The old file is not changed until the copy is complete.** The card proposed
  to drop the schema first. A crash after that would lose the marker, and the
  space with it.
- **Tables are copied one by one, not with `COPY FROM DATABASE`.** That would
  copy the old search index too. The definitions keep their text, because the
  migration compares it.
- **A failed copy is logged and tried again at the next start.** The index is
  opened again after it, because a full disk can make the open instance unusable,
  and that error would look like corruption and discard the index.
- **The rename comes before the old index is closed**, except on Windows, which
  cannot replace an open file. Otherwise another process can open the old file in
  between and later put its own copy over the new index.
- **A full disk never counts as corruption.** DuckDB reports it in words that the
  check did not know, so the index was discarded, also before this change.
- **Nothing is shown in the app.** The server listens before the index is open,
  and the copy takes about a second. `daemon.log` has the sizes and the time.
- **A start that fails closes its connection.** It kept the file in use, so on
  Windows the next attempt could not open the index and discarded it.

## Files affected

- `packages/server/src/db/compact.ts`: new, the check and the copy.
- `packages/server/src/db/duckdb.ts`: compacts before the migration, and removes
  a partial copy together with a discarded index.
- `packages/server/src/db/search-index.ts`: no longer drops the old schema.

## Testing

On a clone of a real index of 0.34.0 with 468,871 events and 3,129 files:

| | Before | After |
| --- | --- | --- |
| File | 3,829 MB | 150 MB |
| Start | | 1.0 s once, then 0.02 s |

- Every table has the same rows, definitions and primary keys, and no file is
  marked to be read again.
- Killed in the middle of the copy: the next start removes the partial copy and
  completes the work.
- On a full disk: the old index opens with all its rows, and the next start with
  free space compacts it.

- An index that the released 0.34.0 built opens with the same sessions and search
  results, and the first pass reads no file.
- Two processes that race for the same old index, 15 times: one compaction each
  time and no lost row.

The integration tests cover the same cases, except the timing of the race. They
check that the lock is still held when the copy is renamed.

## Risks / open questions

- On Windows another process can open the old file in the few milliseconds
  between its close and the rename.
- The copy needs free space for the tables, 150 MB here.
- An index that a development build of main already opened has no marker any
  more. A rebuild on the Settings page gives its space back.
