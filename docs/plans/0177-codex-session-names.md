# 0177 — Use the session names that Codex stores

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#284](https://github.com/vladar107/claudescope/pull/284)

## Context

A Codex session had its first message as the title. Codex makes a short name for most
sessions and shows it in its own lists. It is not in the transcript but in
`~/.codex/session_index.jsonl`, one file for all sessions with a line per change.

## Goal

A Codex session has the title that Codex shows, here and on a machine that downloads it.

## Decisions

- **The last name counts** — Codex appends a line when the name changes.
- **The start of the first message is no title** — Codex stores that as the first name until
  it has made a real one. Such a name is skipped, so the full first message is used and the
  title stays marked as derived.
- **The name is part of the reported size and time** — as for Antigravity (0173), so a session
  is loaded again when its name changes, without any state for it. Only sessions with a name
  are read again after the update, so `indexRevision` stays.
- **A file that cannot be read takes no title away** — a session keeps the title that it was
  indexed with.
- **In a mirror the file is inside `sessions/`** — sync writes nothing outside of a root. The
  upload holds only the lines of the opted-in sessions.

## Approach

1. Read the names in the connector and load a session again when its name changes.
2. Let a shared file for the upload be made from a file outside of the root.

## Testing

Integration tests for a name that comes late or changes, a name that repeats the prompt, an
unreadable file, subagents, and the upload of one project out of two.
