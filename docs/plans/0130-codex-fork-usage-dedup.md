# 0130 — Codex fork copies count usage and tool calls once

- **Status:** done
- **Date:** 2026-12-22
- **PR:** [#186](https://github.com/vladar107/claudescope/pull/186)

## Context

[0128](./0128-codex-fork-edit-dedup.md) fixed file edits only. A `codex fork`
rollout replays the parent's `token_count` records and tool calls, and the
connector marked neither, so both counted again.

Measured on 184 local rollouts: 36 are forks, all of them forked-context
subagents, and none carries a copied tool call or a copied usage record. There
is no `codex fork` rollout, so the double count is latent on this data. Codex's
source confirms that `codex fork` replays the whole history, and that
forked-context subagents drop tool calls. Newer paginated forks may reference
the parent's history and copy nothing.

## Goal

Copied Codex usage and tool calls count once, in the original session.

## Decisions

- **Find the copied prefix by turn id** — turn ids are copied verbatim and are
  UUIDv7, like the thread id, so a turn older than the fork's own thread id was
  copied. On the local forks this agrees with Codex's own
  `subagent_history_start_ordinal` for all 417 turn records. It needs no parent
  file. Rejected: timestamps (rewritten to the fork time), matching ids against
  the parent (breaks when the parent is deleted or on another machine), and
  `subagent_history_start_ordinal` (subagents only).
- **Key usage on turn id plus running total** — both are copied verbatim, and
  the pair is unique across all 8,136 local usage records. The original wins
  the election, and a copy still counts if the original is gone. Turn ids that
  are not UUIDv7 (`rollout-2`) repeat across sessions and give no key.
- **Tool calls follow `forked_from_session_id`** — the existing rule for Claude
  Code and FreeHand, so no route changes.
- **A copied row without a usage key is never canonical** — otherwise it would
  still count as a response.
- **File edits keep their call id key** — Codex rows now have a `message_id`,
  which that election ignores for connectors with fork-stable call ids.

## Approach

1. Detect the copied prefix, split the row at its end, and set `message_id` and
   `forked_from_session_id` in the Codex normalizer, guardian rollouts included.
2. Read both columns in the Codex projection.
3. Bump `SCHEMA_VERSION` so existing indexes rebuild.

## Files affected

- `packages/server/src/connectors/codex/normalize.ts`, `codex.ts` — detection and columns.
- `packages/server/src/data/index.ts` — usage election.
- `packages/server/src/data/file-edits.ts` — ignore `message_id` for Codex.
- `packages/server/src/db/schema.ts` — v39.
- `packages/server/test/codex-forks.integration.test.ts` — fork fixtures and tests.

## Testing

`npm test`, `npm run typecheck`, and a before/after comparison of the
normalized rows of all local rollouts.

## Risks / open questions

- A fork without UUIDv7 turn ids is not detected and counts as before.
- A subagent run card counts tools and tokens from the raw thread, so it would
  include copied calls. Current Codex drops them from subagent forks.
