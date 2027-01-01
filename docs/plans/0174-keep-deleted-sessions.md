# 0174 — Keep sessions after the agent deletes their transcripts

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#285](https://github.com/vladar107/claudescope/pull/285)

## Context

Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default), and the
session then leaves the index. Sync does not help: a machine never downloads its own
uploads, and it holds only the projects that the user chose.

## Goal

With a setting that is off by default, a session stays readable and searchable after
its agent deletes the files. It works for every project and without sync. It adds
nothing to an idle refresh for a transcript that still exists, and no disk use either.

## Decisions

- **Hard links in one folder, and no moves** — `~/.claudescope/kept/<agent>/<root>/<path>`
  holds a link for every transcript, in the layout of a sync mirror. When the original is
  gone, the link is indexed where it is. Two folders with a move between them were
  rejected: a move can stop halfway, and `rename` does nothing when both names are the
  same file.
- **The links are looked through only when something can have changed** — an original left
  the index, a new file is one of the kept ones, a setting changed, in the first pass and
  once an hour. Between these, a refresh checks one file per kept session and nothing per
  link.
- **A session is read from its originals or from its links, not from both** — pi, Grok and
  Antigravity find the parent and the children of a file only below the same root. The
  originals count while one with a part of the main thread exists. So a subagent file that
  the agent deletes alone stays hidden until the main transcript is gone. When only the
  main transcript is gone, the subagent files that remain are read through their links. The
  one exception is a main thread in several transcripts: a deleted one is read next to
  those that remain, or messages would be missing.
- **Gone means `ENOENT` in a pass that could list the source** — an unreadable source, a
  failed discovery or a file that is there but not listed keeps nothing and deletes nothing.
- **A moved transcript is recognised by its inode** — and its old link is dropped. Codex's
  archive is not a source, so an archived session is kept. Judging by the link count alone
  was rejected: a second program that links the files would silently turn the feature off.
- **A deleted copy of a transcript is left out** — when all its rows are in another file of
  the same name and session, such as after a move by a copy. What such a file holds is stored
  in `meta`, so that a restart does not load it only to leave it out again.
- **The rows of the original stay until the link is loaded** — otherwise hundreds of
  sessions are empty for a while after a cleanup, or gone if a load fails. Until then the
  session page reads the links in place of the originals.
- **Companions first, the transcript last, before its `files` row** — a linked transcript
  then has what it needs. A link is never removed because only its original is missing.
- **Files with records of several sessions are our own copies** — for Junie's
  `index.jsonl` and Antigravity's `history.jsonl`, `filterShared` takes the records of each
  transcript when it is linked. So does it for Antigravity's list of desktop conversations,
  from the text that sync makes of the database.
- **A FreeHand fork finds its parent among the kept sessions too** — otherwise its copied
  records would count twice.
- **The link has the name of the file that is there** — Codex compresses old transcripts to
  `.jsonl.zst`, and they keep their `.jsonl` path in the index. A sweep replaces the link of
  the plain file once the compressed one can be read in full. Until then the plain file
  takes space.
- **No compression** — the readers and DuckDB need plain files, and only deleted sessions
  take space. It can follow without a change to the layout.
- **opencode is left out** — one database holds all its sessions.
- **No schema change** — a new column would make every index read all transcripts again.
  Which sessions are kept follows from the paths in `events` and is held in memory.
- **Kept sessions belong to this machine** — without a resume command, and not in Live.
  Sync does not upload them; what it uploaded before stays as it is today.
- **Turning it off removes the links, not the kept sessions** — a link would otherwise hold
  the space of a file that is deleted later. The links of a session that has already lost a
  file stay, too. A `settings.json` that cannot be read does not
  count as turned off.
- **Limits count from the deletion and remove whole sessions** — from the `ctime` of the
  link, which the deletion of the original sets. From the last activity, a limit of 30 days
  would delete what Claude Code deletes after 30 days at once.

## Approach

1. `data/kept/links.ts`: link a transcript with its companions and records, remove it, and
   remember what could not be linked. Another disk or a file system without links stops the
   attempts for that root for an hour; other errors are retried per file.
2. `data/kept/select.ts`: decide which links to index, apply deletions and limits. Only an
   index pass changes the folder; routes leave requests for the next pass.
3. `data/indexing/index.ts`: link a changed file when it is loaded, and the others in slices
   after the pass.
4. `data/kept/sessions.ts`: which sessions are kept.
5. API: `SessionMeta.kept`, `GET /api/kept`, `DELETE /api/kept`,
   `DELETE /api/kept/sessions/:id`.
6. Web: a "kept" badge in the list and on the session page, delete there, and a Settings
   section with the setting, limits, used space, failures and "Delete all".
7. Benchmark option `--keep`, and docs.

## Files affected

- `packages/server/src/data/kept/` — new.
- `packages/server/src/data/indexing/index.ts`, `indexer-lifecycle.ts`, `config.ts`,
  `settings.ts`, `data/live/`, `data/sessions/meta.ts`, `routes/` — as above.
- `packages/shared`, `packages/web` — types and UI.
- `connectors/freehand/normalize.ts` — the kept parent of a fork.
- `docs/usage.md`, `docs/configuration.md`, `CLAUDE.md` — what users and agents must know.

## Testing

Integration tests on temp folders: delete, append, replace, move and restore an original;
an unreadable source; a partial session per connector with a parent lookup; shared files;
a restart and a lost index between link and sweep; the setting turned off; limits and
deletion; a link that fails. Every kept file keeps its inode, mode and content after each
step. The index after the steps equals a rebuild's. Benchmark with the setting off against
`main`, and on against off.

## Risks / open questions

- macOS needs about 10 µs instead of 5 to look up a file that has a hard link, also after
  the link is gone. A refresh looks up every transcript, so the setting costs about 5 ms per
  1000 transcripts there: +9.9 % in the benchmark, whose refresh takes 3 ms. The code adds
  under 0.1 ms.
- A source that is pointed to another directory leaves its earlier sessions as kept ones.
- The original counts first, also when it is shorter than what was kept. An agent process
  that is still open can write a new, short file after the cleanup, and that file then
  replaces the kept one. Setting the old one aside is possible, but needs a rule for showing
  two versions of a session.
- Possible next steps: compress kept files; download this machine's own uploads of sessions
  that were deleted before the setting was on.
