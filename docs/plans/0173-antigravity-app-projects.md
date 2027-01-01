# 0173 — Project and title of Antigravity desktop sessions

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#280](https://github.com/vladar107/claudescope/pull/280)

## Context

The Antigravity connector took the folder of a conversation from `history.jsonl`, which
only the CLI writes. Every session of the desktop app therefore landed in
"(unknown — Antigravity)", under its first message as the title. The app records both in
`conversation_summaries.db`, a SQLite database that also holds the text of every
conversation for its search. The CLI keeps the same database, so its titles are there too.

## Goal

A desktop session is in the project of its folder and has the title that the app shows,
here and on a machine that downloads it.

## Decisions

- **A short-lived copy of the database is read** — SQLite creates or deletes files beside a
  database even when it opens it read-only, and nothing may be written to the agent's folder.
  Opening it in place with `readonly_shm` or `immutable` was rejected: an app that quits at the
  same moment still gets an empty `-wal`, and Node before 22.15 cannot pass these options. The
  copy is in `~/.claudescope` and is deleted at once. A database over 16 MB is copied at most
  every 30 seconds, because a running agent changes it at every step.
- **The code for it is not specific to the agent** — `connectors/foreign-sqlite.ts` is the
  place for every connector that reads the live database of an app.
- **The first local folder wins** — a session has one project here, and a workspace can have
  several folders.
- **A chat without a project goes to "(no project)"** — one group for all agents, because the
  user made the same choice in each app. "(unknown — Antigravity)" stays for a folder that
  is not recorded.
- **`history.jsonl` still wins for the folder** — the CLI's sessions keep their project.
- **The folder and title are part of the reported size and time** — small numbers made from
  both are added, so a session is loaded again when the app names it or its folder later. This
  needs no state of its own, and works for a downloaded copy too. Two titles share their
  numbers in one of a million cases.
- **A database that cannot be read changes nothing** — a session keeps the folder and title
  that it was indexed with. This includes a database with another schema.
- **Sync uploads a made file, never the database** — `conversation_summaries.jsonl` holds the
  id, title and folder of the opted-in sessions only. Of several folders it names only the
  one in use.

## Approach

1. Read another app's SQLite database in one shared place.
2. Read folder and title in the connector, and load a session again when they change.
3. Let a connector make a shared file for the upload from a file that stays here.

## Testing

Integration tests for the database in each state (app running, closed, unreadable), a late
title, a chat without a project, and the upload of one project out of two.
