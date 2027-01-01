# 0175 — Mark Claude Code sessions that were started in Zed

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#282](https://github.com/vladar107/claudescope/pull/282)

## Context

Zed runs its Claude agent on the SDK, so the transcript's `entrypoint` is `sdk-cli`, as for
any other program that uses the SDK. Nothing in the transcript names Zed. Only Zed's own
SQLite database links the two: its table `sidebar_threads` holds the session id of each thread.

## Goal

A Claude Code session that was started in Zed has the client "Zed" on its row, in the client
filter and in `--surface zed`.

## Decisions

- **Only ids are read** — the session ids of the threads of the agent `claude-acp`, from a
  short-lived copy of the database. No title, folder or text leaves it.
- **A session is marked only when its id is listed** — no guess from the folder or the time.
- **Only an SDK client is replaced** — Zed can also list a session that was started in the CLI,
  and the client is where a session started.
- **The list is asked in every pass, not when a transcript is read** — Zed may write its row
  after the session is indexed. Only the client of the sessions that differ from the list is
  written, in one statement, so a pass that stops halfway loses nothing. No transcript is read.
- **The index keeps the last list** — when the database cannot be read, the sessions keep their
  client. A thread that was deleted in Zed loses it, so that the index equals a rebuilt one.
- **A changed database is read at most every 30 seconds** — Zed writes to it all the time while
  it runs. Without Zed, a pass costs one look for a missing folder.
- **All release channels, by folder name** — each has a database of its own in Zed's data folder
  on macOS, Linux and Windows. `ZED_DATA_DIR` names another data folder. If one of the databases
  cannot be read, no client changes until it can.
- **Sync does not carry the client** — on another machine such a session stays "SDK (cli)". An
  upload of its own for one label is not worth it.

## Approach

1. An optional connector hook, `sessionClients`, names sessions that another app lists.
2. The indexer stores the list in `meta` and applies it whenever it derives a session.
3. The web UI keeps the names of all clients in one map.

## Testing

Integration tests for a late row, a deleted thread, an unreadable database, a session of the
CLI that Zed lists, several channels, and a machine without Zed.
