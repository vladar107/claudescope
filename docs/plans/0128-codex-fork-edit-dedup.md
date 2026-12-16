# 0128 — Fork-copied Codex file edits count once

- **Status:** done
- **Date:** 2026-12-16
- **PR:** [#184](https://github.com/vladar107/claudescope/pull/184)

## Context

[0126](./0126-fork-edit-dedup-message-id.md) keys the `file_edits` fork
election on the billed call's `message_id`. Codex records none, and its
normalizer builds uuids from the session id, so the `(uuid, tool_use_id)`
fallback never matches a copy. Copies come from `codex fork` (the whole
rollout, copied verbatim) and from forked-context subagents (`forked_from_id`
in `session_meta`), which re-key under the root session, so a replayed
`apply_patch` could count twice inside one session.

## Goal

A Codex fork's or forked subagent's copied edits are non-canonical, and the
original keeps the edit.

## Decisions

- **Keep the replayed history; don't skip it in the normalizer** — the
  normalizer does not skip it today, and the copy is the fork's context, as
  Claude Code fork copies are kept. A fork marks no boundary between copied
  and own records, and current Codex rewrites some copied records, so
  matching them against the parent is not reliable.
- **Key on the call id** — Codex copies `call_id` verbatim (checked against
  Codex's fork code and local rollouts) and the ids never repeat across
  sessions, so rows of a connector declared in
  `connectorsWithForkStableToolUseIds()` partition on
  `(tool_use_id, file_path)` without the uuid. Rejected: the record timestamp
  plus call ordinal, because a fork rewrites every copied record's timestamp
  to the fork time.
- **Rank repeats of a call id within its source file** — a copy replays its
  records in order, so the ranks line up, and two edits of one file under a
  reused id (a local provider) stay apart.
- **The earliest copy wins** — Codex sets no `forked_from_session_id`, and a
  copy is always written after its original, so the election orders by
  `forked`, then `ts`. Without this, a fork whose id sorts first would take
  the edit, and the digest would date it to the fork.
- **Edits only** — usage and tool counts of copied Codex rows are untouched.

## Approach

1. Declare Codex in a new capability set in `data/agent-capabilities.ts`.
2. Drop the uuid from the election key for those rows and add `ts` to the
   ordering in `electCanonicalEdits`.
3. Bump `SCHEMA_VERSION` to 38 so existing indexes re-elect.
4. Fixtures: a `codex fork` rollout and a forked-context subagent, both
   copying the parent's patches with fork-time timestamps.

## Files affected

- `packages/server/src/data/agent-capabilities.ts` — fork-stable tool id set.
- `packages/server/src/data/file-edits.ts` — election key and ordering.
- `packages/server/src/db/schema.ts` — v38.
- `packages/server/test/file-edits.integration.test.ts` — fork fixtures and test.

## Testing

`npm test`, `npm run typecheck`. The new tests fail without the key change
(copies count), without the `ts` ordering (the fork takes the edit), and
without the rank (a reused id merges two edits).

## Risks / open questions

- A `codex fork` copy still counts the copied tool calls, and the parent's
  `token_count` records it copies. Follow-up: CLA-45.
- A forked subagent's copies still show in the session's Files changed tab.
