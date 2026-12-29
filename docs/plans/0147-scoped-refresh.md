# 0147 — Refresh only the changed sessions

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/225

## Context

A refresh costs the same however little changed (plan
[0145](./0145-oom-refresh-cpu-and-rewrite.md), fixes 8 and 9). The usage
election, the `sessions` rebuild and the fallback titles run over every session
and event, and the file edits step loads the whole changed session again. The
prototypes of both fixes were equal to the unchanged code for appended lines
only, and failed when files moved between sessions.

## Goal

A pass that only loaded files updates the sessions those files can affect, and
loads a session for its file edits only when its edit calls changed. After any
sequence of passes the index tables equal those of a full rebuild.

## Decisions

- **Collect what a load can change before it deletes the old rows** — `loadFile`
  returns the sessions the file had and has now (through `events`,
  `compactions`, `titles`, `pr_links` and `files.session_id`) and the billed
  calls that the new version of the file lost. The prototype looked only at the
  rows after the load, so it missed a session that a file had left.
- **Sessions that share a billed call count as changed** — a fork or resume copy
  moves the elected usage row between sessions.
- **The full path stays for everything else** — a removed file, a failed file, a
  relink, a reload, a copy that displaces another machine's, an unfinished
  earlier finalize, and the first finalize on a connection.
- **Raw remote directories live in the in-memory `stage` database** —
  `applyProjectLinks` overwrites `sessions.project_cwd` of remote sessions, and
  the links have to be resolved again from the raw value, because a new local
  project can link a remote session that did not change. A column in `sessions`
  was rejected: a DDL change makes an upgrade read every transcript again.
- **An edit signature instead of a row count** — a count misses a file that
  moves to another session. The signature hashes the identity of every row with
  an edit call and the session its file belongs to. It is kept only when the
  extraction found every indexed call, so a file that could not be read is tried
  again. It is not used for a session with a file that also holds a shadowed
  copy, because the lines of that copy have no index rows.
- **Only Claude Code and Codex skip the file edits step** — a connector declares
  `fixedEditCalls` when an indexed edit call never changes and a session is read
  from its own files alone. Junie and opencode rewrite rows in place, Antigravity
  can rename an earlier call, and Grok and pi read child files outside the list,
  so index rows cannot prove that their edits are the same. Those are extracted
  after every change, as before.
- **Signatures live in memory, per connection** — after a restart the first
  change of a session extracts its edits once. Nothing is persisted, so nothing
  can go stale across versions.

## Approach

1. `loadFile` returns `previous`, `stored`, `lostCalls`, `lost` and `beaten`.
2. `electCanonicalUsage`, `rebuildSessions` and `applyFallbackTitles` take an
   optional scope and keep one SQL text for both paths.
3. `applyProjectLinks` reads raw remote directories from the `stage` table.
4. `refreshFileEdits` compares signatures and reports whether it wrote rows;
   the edit election runs only then, or on the full path.
5. `doReindex` picks the scoped path or the full one.
6. Measure with `growing_session_refresh`, and count how often passes over real
   transcripts, mirror machines included, take the full path.

## Files affected

- `packages/server/src/data/indexing/{index,load-file,sessions-table,fallback-titles,file-edits}.ts`
- `packages/server/src/data/projects/links.ts` — `applyProjectLinks`
- `packages/server/src/connectors/{types,claude-code/claude-code,codex/codex}.ts` —
  `fixedEditCalls`
- `CLAUDE.md` — one gotcha

## Testing

An integration test compares every index table with a fresh build after appended
lines, a removed file, a file that moves between sessions, a shadowed copy, a
reload after an upgrade, a fork that takes over a billed call, a rewritten file
and a new local project that links an unchanged remote session.
`npm test`, `npm run typecheck`, and `npm run bench` before and after.

## Results

`growing_session_refresh` on a copy of this machine's transcripts with two
mirror machines and 447,000 events. Median of 8 and 4 steps, with search index
rebuilds kept out of the numbers:

| One refresh | Before | After |
| --- | --- | --- |
| Transcript of 10.2 MB, elapsed | 2,739 ms | 869 ms |
| Transcript of 10.2 MB, CPU | 7,993 ms | 1,739 ms |
| Transcript of 749 MB, elapsed | 13,648 ms | 5,334 ms |
| Transcript of 749 MB, CPU | 31,707 ms | 17,091 ms |

Other work ran on the machine, at a load of 5 to 7, so the times are higher than
in plan 0145. For the typical transcript the usage election went from 548 to
55 ms and the `sessions` rebuild from 709 to 76 ms. The TypeScript of the large
one went from 7.6 s to 0.2 s of CPU. The generated corpus of `npm run bench` has
50 sessions, too few to show the first fix: 561 to 497 ms, and 1,002 to 987 ms
of CPU.

A replay of one real day in half-hour passes, 80 files of three machines, took
the scoped path in 21 of 22 passes that found changes. The first one, on an
empty index, took the full path. Every index table was equal to a fresh
build's. The daemon log of this machine holds 973 passes with changes and no
failed file. The log does not record removed files, and the replay removes
none.

## Risks / open questions

- Stale session totals or a stale Files changed tab if a dependency was missed.
  The index stays rebuildable.
- A stored title or PR link stays with a session when the file that supplied it
  moves to another session and the old one keeps other files. A fresh build has
  none. This was so before and is not changed here.
