# 0181 — Read opencode's database from a copy

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#292](https://github.com/vladar107/claudescope/pull/292)

## Context

opencode keeps all sessions in one SQLite database, which was opened in place, read-only.
SQLite then still creates `-wal` and `-shm` files beside a closed database, and changes the
`-shm` file of an open one. That breaks the rule to never write to an agent source.

`readForeignDatabase` reads from a copy, but copies the whole database in each call. opencode's
is read in every pass, once more for each session that changed, and by the session page.

Measured on macOS with a database of 1.9 GB, on a busy machine: Node's `copyFileSync` took 5 to
7 seconds, as it never clones there. `cp -c` took 8 to 25 ms.

## Goal

Reading opencode's sessions changes nothing in its folder, and a large database does not slow
the server down.

## Decisions

- **All reads share one copy** — it is replaced when the database, its log or its journal
  changes, and deleted at exit or when nothing read it for a minute plus the time for which the
  next copy has to wait.
- **Large files are cloned with `cp -c` on macOS** — this also helps Zed and Antigravity.
- **An expensive copy is used for longer** — for a database above 16 MB with its log, for 20
  times as long as the copying took. Copying then takes at most about 5% of the time, and new
  messages show up later only where the file system cannot clone. A failed copy counts too. When
  it failed because opencode was writing, the copy before it stays in use.
- **The list of sessions is remembered with the version it was read from** — a pass over an
  unchanged database then needs no copy.
- **Rejected: a hard link to the database beside a copy of the log** — no bytes to copy, but
  SQLite would take locks on opencode's own file.
- **Rejected: to open it in place as `immutable`** — it misses the rows that are only in the log.

## Testing

The folder is the same before and after listing and reading, with the database closed and with
another process writing to it. Rows that are only in the log are read. Further tests cover when
a copy is shared, replaced and deleted.
