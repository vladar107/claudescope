# 0182 — Name automatic messages in the Markdown export

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#289](https://github.com/vladar107/claudescope/pull/289)

## Context

An agent's harness stores its own messages with the role `user`: a subagent's report, a task
notification, a compaction summary. The session page folds them as system messages. The
Markdown of the page's export, `claudescope session` and the MCP server called them "User".

## Goal

A message that the page folds has the same name in the Markdown, and only the other messages
of the role `user` are called "User".

## Decisions

- **One rule in `packages/shared`** — `classifySystemTurn` decides for a whole turn, not for
  its text, because `isMeta` and the other blocks count too. The page and the Markdown call it.
- **Only the heading changes** — the Markdown keeps the full text of the message, with the
  notices for the model that the page leaves out of a subagent's report.
- **The page's rule stays as it was** — some messages of the harness, such as the feedback of a
  stop hook, are not in it. The page and the Markdown both still show them as the user's (CLA-143).

## Approach

1. Move the rule from `packages/web` to `packages/shared/src/system-turn.ts`.
2. Use it in `ThreadView.tsx` and for the headings in `markdown.ts`.

## Testing

Unit tests of the Markdown and of the rule: a subagent's report, other automatic messages, and
a user who types the same words.
