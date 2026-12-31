# 0167 — Keep the sessions of a source that cannot be read

- **Status:** done
- **Date:** 2026-12-31
- **PR:** https://github.com/vladar107/claudescope/pull/268

## Context

A transcript that cannot be read keeps its indexed rows. A folder above it did
not count as unreadable: discovery returned no files for it, which the indexer
takes for a deletion. A parent transcript or a side file that could not be read
could also move a subagent to another session, or cost a session its usage.

## Goal

A source that cannot be read keeps what was indexed from it, in the session where
it was. One that does not exist still loses it. The other sessions of the agent
are still indexed.

## Decisions

- **Discovery reports what it cannot read, and goes on** — `discover` takes a
  callback for the path, and the indexer keeps every indexed file at or below it.
  Throwing would stop all sessions of the agent for one folder.
- **Only `ENOENT` and `ENOTDIR` mean that nothing is there** — any other error
  is doubt.
- **The normalize cache remembers the session of a subagent** — it holds the rows
  of the last successful read, so it outlives a restart. A state file of its own
  would have to be kept in step with it.
- **A Codex or Grok subagent that was never indexed waits for its parent** — while
  its session is not known, its load fails and is tried again. A Codex run of
  `depth` 1 names its session itself, so it does not wait. An Antigravity
  conversation does not say that it is a run: it is indexed as a session, and
  moves once the parent can be read.
- **A Codex guardian review waits too, indexed or not** — its stored cost comes from
  the parent's model and would stay wrong.
- **Side files are checked in `prepare` only** — the session page still shows a
  thread without its `updates.jsonl` or `summary.json`.
- **File edits are repaired, not kept** — they are extracted from the files on disk.
  An unreadable file of the session is marked outdated, so it is read again once it can
  be, also after a restart.

## Approach

1. `connectors/source-files.ts`: list and stat with a report of what is unreadable.
2. Every connector's `discover` and `mirrorRoots` report; the indexer preserves.
3. Codex, Antigravity and Grok fall back to `lastPrepared` of the cache.
4. Grok, FreeHand and Copilot fail the load while a side file is unreadable.
   Antigravity keeps the folder of a conversation while `history.jsonl` is, and reads a
   new one again afterwards.
5. A FreeHand fork keeps the marks of its copied records while its parent is unreadable.

## Testing

Integration tests per connector with an unreadable folder, index file, side file
and parent, before and after a restart, and the same paths deleted.

## Risks / open questions

- While Junie's `index.jsonl` cannot be read, its sessions stay but get no updates.
- FreeHand tool output that cannot be read still loses its error text. Failing the
  load for it would also stop a fork, whose copied records use the output of its parent.
- While any folder is unreadable, a guardian review whose parent is not found waits,
  as the parent may be in that folder.
- While a file is unreadable, "Files changed" can miss its edits.
