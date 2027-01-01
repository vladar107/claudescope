# 0178 — Codex desktop sessions: project, client and subagent counts

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#283](https://github.com/vladar107/claudescope/pull/283)

## Context

The Codex desktop app gives a chat without a project a folder of its own,
`~/Documents/Codex/<date>/<first words>`, so each such chat became a project here. The
client that started a Codex session is recorded (`session_meta.originator`), but it was not
shown. The file of a forked subagent starts with a copy of its parent's records, and its
row counted them: 6 tool calls for a subagent that made 1.

## Goal

Chats without a project are one group, Codex sessions name their client, and a subagent's
row counts only what the subagent did. The totals of a session stay as they are.

## Decisions

- **Only the app's own chat folders match** — the session was started in the app, and its
  folder has exactly that form. The app has no setting for another place. A terminal session
  in such a folder stays in the project of the folder.
- **The group is decided at the session, not in the events** — resume needs the real folder,
  which the events keep. `runtime_workspace_roots` also tells such a chat apart, but it would
  need a new column of `events`, and a changed table makes every agent's transcripts be read
  again.
- **The terminal UI is `cli`, as for Claude Code** — one filter then holds both, and the
  usual client gets no badge. Other clients keep their recorded name.
- **A copied row counts as the client of its own file** — Codex records the client once per
  file, so a fork that was not continued yet has one too. Claude Code's copies name the
  client of the original, so there they stay out.
- **Copied turns stay visible in the subagent's thread** — they are its context. Only the
  turns, tool calls and tokens of its row leave them out.

## Approach

1. Put the client into `events.entrypoint`, which already leads to the badge, the filter
   and `--surface`.
2. An optional connector hook, `outsideProjectSql`, names the sessions of the group.
3. The connector names the copied events of a run, and the counts skip them.

## Testing

Integration tests for the group and its near misses, resume, the client of a session and of
its fork, and the counts of a forked subagent next to the totals of its session.
