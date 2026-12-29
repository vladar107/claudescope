# 0151 — Load a subagent's thread when it is opened

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/232

## Context

The session page loads every subagent's whole thread, although a run is closed
until the reader opens it. For a 438 MB session in 589 files the main transcript
takes 0.25 s to read, all files take 3.3 s, and the answer has 55 MB. An open
page of a session that is being written loads all of it again after every
change. Follow-up card 4 of [0145](./0145-oom-refresh-cpu-and-rewrite.md).

## Goal

The page opens from the main transcript and a summary of each run. A run's
thread is read when the page shows or needs it, and a live page loads only what
changed. The default answer of `GET /api/sessions/:id`, and with it the CLI
`--json` shape and the MCP tool, stays byte for byte the same.

## Decisions

- **The page asks for it: `?subagents=summary`.** Each run then comes without
  `thread`, with `startedAt`, `editedFiles` and `version`. Changing the default
  was rejected, because CLI scripts read it.
- **Threads come from `GET /api/sessions/:id/subagents`**: `?ids=a,b`, `?turn=<uuid>`
  for a link to a turn inside a run, or every run without either. One route for
  many runs, because a request per run would read the one file of an inline
  format again each time.
- **The totals come from the index, but only while it is current for the file.**
  A run's file is not read when the `files` row has the file's time and size, the
  index has events for it, no copy of it is shadowed, it spawned nothing itself,
  its edits are extracted, and its first turn and prompt are the first in time too.
  Any other run is read in full, so a summary is never older than the file. No
  schema change.
- **A run that spawned others is read in full.** Its spawning calls place the
  nested runs, and few runs have any.
- **The head of a run's file gives its label.** The type and ids are in the
  `.meta.json`; the prompt, which can stand in for the description and links old
  runs, is in the first user record. The reader stops there.
- **Claude Code only for the skipped reads**, through an optional connector hook,
  `subagentFiles`. The other connectors read a session in full and the page still
  gets the small answer.
- **`version` says whether a loaded thread is stale.** The file's time and size
  where a run has a file of its own, else a digest of the thread. Counts and text
  lengths were rejected: Codex adds a turn's usage later.
- **A refresh sends `settled`, a digest of all but the last 20 turns it has**, and
  gets the turns after them. When one of the named turns has changed, the answer
  has the whole thread. The first design used `offset` and compared one uuid,
  which proves nothing for the connectors that number their turns. Turns that are
  kept keep their identity, so React skips them.
- **A run is kept fresh only while something shows it**: an open block, a link into
  it, an active find or the Files changed tab.
- **The new route always sends image links.** Each file is a load of its own, and
  would keep as many images as a whole session may.
- **Find and export load every run, the Files changed tab the runs with edits.**
  Searching on the server was rejected: find matches tool inputs and results,
  which the index does not hold. Main thread matches show at once.

## Approach

1. `parser.ts`: split the linking of runs from the assembling of threads.
2. Claude Code: `subagentFiles` with `agentIdOf` and `readHead`.
3. `data/sessions/subagent-summaries.ts` and `subagent-threads.ts`.
4. The two answers in `routes/sessions.ts`, through the shared builds.
5. Web: `useSubagentThreads`, the merge of a live refresh, and the users of the
   threads: subagent block, link to a turn, find, Files changed, export.

## Files affected

- `packages/shared/src/api/sessions.ts`: the new answers and query fields.
- `packages/server/src/data/sessions/`, `routes/sessions.ts`,
  `connectors/types.ts`, `connectors/claude-code/claude-code.ts`.
- `packages/web/src/pages/session/`, `packages/web/src/api/client.ts`.
- `CLAUDE.md`: a gotcha.

## Testing

- `npm test`, `npm run typecheck`.
- For every local Claude Code session with subagents, the summaries compared with
  the runs of the full answer, and the threads with its threads.
- The page driven in a browser against fixtures.
- Time and answer size of the 589-file session, before and after.

## Risks / open questions

- `slug` can be missing from a summary, because it can first appear after the
  prompt. The page shows it only for a run without a description.
- A user turn with nothing but an image is not in a summary's `messageCount`: its
  index row looks like one that only holds tool results. An assistant record
  without any content is counted.
- A record that DuckDB cannot parse, such as one with half of a surrogate pair, is
  missing from a summary's totals, as it is from the session's. None of 918 local
  subagent files has one. Opening the run shows it.
- The first find in a session with many subagents waits for their threads, as the
  page load does today.

## Results

The 589-file session (438 MB, 588 runs, 2,654 turns in the main thread), on a busy
machine, three requests each:

| Answer | Time | Size |
| --- | --- | --- |
| Whole session, as before | 11.2 to 14.3 s | 60.0 MB |
| Page (`subagents=summary`) | 2.5 to 3.1 s | 5.8 MB |
| Live refresh (`settled`) | 1.6 s | 0.3 MB |
| One run's thread | 0.06 to 0.09 s | 0.1 MB |

- No run of that session was read in full. Its summaries equal the runs of the
  whole answer, but for `slug` in 4 runs.
- In 63 other local sessions with 320 runs, the summaries differed only in `slug`
  (18 runs), and 28 runs were read in full.
- The page was driven in Chromium against a session with nested runs: opening,
  links, find, Files changed, export, live updates, and a failed load with a retry.
  It found one bug: with the threads loaded later, a match in a code block lost its
  mark when the block got its colours. The page now loads the highlighter at once.
