# 0126 — Fork-copied file edits count once for synthesized-id connectors

- **Status:** done
- **Date:** 2026-12-13
- **PR:** [#182](https://github.com/vladar107/claudescope/pull/182)

## Context

`electCanonicalEdits` (`data/file-edits.ts`) elected one `file_edits` row per
`(uuid, tool_use_id, file_path)`. Claude Code keeps both ids across fork
copies. FreeHand builds them from the session id (`<session>-NNNNNN`,
`<session>-call-N`), so a fork's copied edits never matched the original's,
and Impact counted them twice. Found during CLA-37 (#176); it shows when a
legacy FreeHand session that used `apply_patch` is forked.

## Goal

A FreeHand fork's copied edits are non-canonical, while distinct edits made
in one billed call stay distinct.

## Decisions

- **Key on the billed call's `message_id` when the row has one** — FreeHand
  rows already carry `freehand:<ts>:<request>`, shared by an original and its
  copy, and the usage election trusts the same id. Rows without one keep the
  old `(uuid, tool_use_id)` key.
- **Within one billed call, rank edits of the same file by `tool_use_id`** —
  `(message_id, file_path)` alone would merge two edits of one file in one
  call. A copy replays the call's records in order and its ids differ only by
  the session prefix, so lexical ranks line up. Rejected: stripping the
  session prefix from ids, which is FreeHand-specific logic in `data/`.
- **One rule for every connector** — Claude Code rows also have
  `message_id`; their copies keep tool ids, so the ranks match and counts do
  not change.
- **Codex is out of scope** — it records no billed-call id, so this key does
  not reach it. Tracked as a follow-up card.

## Approach

1. Rewrite the election partition in `electCanonicalEdits`.
2. Bump `SCHEMA_VERSION` to 37 so existing indexes re-elect.
3. FreeHand integration fixture: a fork of the legacy-patch session that
   patches one file twice in one call.

## Files affected

- `packages/server/src/data/file-edits.ts` — election key.
- `packages/server/src/db/schema.ts` — v37.
- `packages/server/test/freehand.integration.test.ts` — fork fixture + test.

## Testing

`npm test`, `npm run typecheck`. The new test fails on the old election
(copied edits count twice).

## Risks / open questions

- Two unrelated sessions sharing a `message_id` would also share edits; the
  usage election already makes the same assumption.
- Codex fork/forked-context subagent copies: follow-up CLA-44.
