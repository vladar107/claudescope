# 0124 — Refused calls for opencode, Codex and Copilot

- **Status:** done
- **Date:** 2026-12-13
- **PR:** [#181](https://github.com/vladar107/claudescope/pull/181)

## Context

Follow-up of [0121](./0121-optimize-skill-harness-insights.md) (footnotes 5 and
7). `denied-calls` worked for Claude Code and Copilot only, and Copilot's
normalizer projected every `denied-*` kind to one text, so the user's "no"
and a rule's read the same.

## Goal

A refused call reaches `events.tool_error_text` in a shape the connector's
`refusalKindSql` names, for every harness whose refusal shape a real record or
the harness's own source and docs confirm.

## Decisions

- **opencode** — a failed call has no `state.output`; its reason is in
  `state.error` (`errorMessage(error)` in `session/processor.ts`, the
  `toString()` form with an `Error:` prefix in early 1.x). Every tool now
  falls back to it, as `apply_patch` already did. Kinds: `user`
  (`The user rejected permission…`, also its feedback variant) and
  `permission rule` (`The user has specified a rule…`).
- **Codex** — six real guardian rejections in local rollouts, all inside the
  JavaScript `exec` wrapper, which reports a failed script without exit code
  or `is_error`. A `Script failed` envelope now sets `is_error`, which also
  counts the ordinary script failures the connector missed before. A bare
  refusal answer (`This action was rejected due to unacceptable risk.`,
  `exec command rejected by user`, `patch rejected by user`, from Codex's
  `tools/events.rs`) sets it too, so a patch refused that way is demoted and
  never reaches Files changed. Inside the wrapper the refusal follows any
  output the script printed, and a refused nested call quotes Codex's raw
  message in a `CreateProcess { message: "Rejected(\"…` wrapper (the user's
  raw message is `rejected by user`). Kinds: `auto review`,
  `auto review failure` (the review itself didn't run: usage limit, not
  started) and `user`.
  `user rejected MCP tool call` stays out: how it reaches the rollout is
  unconfirmed.
- **Copilot** — each `denied-*` kind projects to its own text: `user`,
  `assisted approval` (`decisionSource: assisted_approval`, which the SDK
  docs say also saves as `denied-interactively-by-user`), `permission rule`,
  `no approval rule`, `content exclusion policy`, `permission hook`; an
  unknown kind keeps its name (`Permission denied (denied-…).`) and reads as
  `permission`. Current runtimes end
  a denied call with a failed `tool.execution_complete`, which used to
  overwrite the denial with an empty result; the denial now wins over a
  failure, and the call id falls back to the `permission.requested` one when
  the completion doesn't carry it.
- **Antigravity stays undeclared** — its refusal texts are in the binary, but
  the only local transcript match is the agent reading Claudescope's own
  source.
- **Schema v36** — existing rows are re-normalized.

## Files affected

- `connectors/opencode/{normalize,extensions,opencode}.ts`
- `connectors/codex/{refusals,normalize,codex}.ts`
- `connectors/copilot/{normalize,copilot}.ts`
- `data/agent-capabilities.ts` — `REFUSAL_SIGNAL` gains opencode and Codex.
- `db/schema.ts` — v32.

## Testing

Integration tests per connector, each failing with its normalizer fix
reverted: opencode (both texts, the `Error:` form, a non-refusal failure),
Codex (nested and direct guardian, review failure, user exec and patch, a
nested user refusal after printed output, an ordinary script failure, the
refused patch kept out of `file_edits`), Copilot (denial after a failed
completion, call id from the request, assisted approval, an ordinary
`Permission denied (publickey).` failure that stays unclassified). Against the local Codex rollouts the SQL reads the six
real refusals as 4 `auto review` and 2 `auto review failure`.

## Risks / open questions

- Codex `user rejected MCP tool call` and Antigravity's texts wait for a real
  record.
- Counting failed `exec` scripts raises Codex `tool_error_count` for existing
  sessions after the re-index; that is the honest number.
