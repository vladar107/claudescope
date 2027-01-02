# 0183 — Codex: read archived sessions

- **Status:** done
- **Date:** 2027-01-02
- **PR:** [#294](https://github.com/vladar107/claudescope/pull/294)

## Context

`codex archive` moves a session out of `~/.codex/sessions`, the only folder that was read,
so the session left the index. Tested with Codex 0.180.0 in an empty Codex home:

- The rollout goes from `sessions/YYYY/MM/DD/` to one flat folder, `archived_sessions/`. Its
  name, content, inode, time and compression stay, and so does the session id. The rollouts
  of its subagents go with it. A subagent can also be archived alone.
- `codex unarchive` moves it back to the folder of the date in its name, and sets its time to now.
- `codex resume` and `codex fork` refuse an archived session and ask for `codex unarchive` first.

## Goal

An archived session stays the same session everywhere: list, search, cost, kept files, sync.

## Decisions

- **An archived rollout keeps its path below `sessions/`** — as a compressed one keeps its
  `.jsonl` path. The path follows from the date in the name. Archiving then changes no row, and
  subagents, forks and reviews still find each other. A second root was rejected: lookups stay
  inside one root, the rows would be deleted and loaded again, and sync never removes the
  uploaded file, so other machines would show the session twice.
- **Archived sessions show like the others, without a mark** — they are still work that was done
  and paid for. Only the resume and fork commands differ: they run `codex unarchive` first.
- **Sync uploads them, under the same path** — an upload from before the archiving stays the same
  file, and machines with an older version read it too.
- **No new setting** — the archive is the folder `archived_sessions` beside the sessions folder.
- **An archive that cannot be read keeps all indexed Codex sessions** — any missing one may be in it.
- **If a rollout is in both folders, the one in `sessions/` counts.**

This replaces the note in [0174](./0174-keep-deleted-sessions.md) that the archive is no source.

## Approach

1. `rollout-file.ts`: map between the two paths, and look for a rollout in both places.
2. `walkRollouts`: list the archive before and after the walk, because a session can move meanwhile.
3. `AgentConnector.storedPath`: where a transcript is now, for kept files and the upload.
4. `ResumeSpec.beforeArgv`: the command to run before resume or fork.

## Testing

Integration tests: the index, pages and findings are the same before and after archiving, plain
and compressed, also as a fresh index; a subagent or its parent archived alone; an unreadable
archive; kept files; an upload after archiving; the resume command. Manually, against folders
that `codex archive` made.

## Risks / open questions

- A rollout whose name has no date is not read from the archive.
- An open session page shows the new resume command only after a reload.
