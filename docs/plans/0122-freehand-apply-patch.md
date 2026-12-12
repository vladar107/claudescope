# 0122 — FreeHand: map legacy apply_patch calls to file edits

- **Status:** done
- **Date:** 2026-12-13
- **PR:** [#176](https://github.com/vladar107/claudescope/pull/176)

## Context

Older FreeHand versions edited files with an `apply_patch` tool; current
versions only use `bash`. The FreeHand connector (plan 0118) passes
`apply_patch` through raw, so those edits never reach the Files changed tab,
which CONTRIBUTING.md's connector guide requires. 0118 lists it as a
follow-up.

FreeHand's public source no longer writes the record, so the format comes from
its readers (`freehand/export.py` `export_html`, `session.export_markdown`):

- `tool_call` `{tool: "apply_patch", args: "{\"patch\": \"*** Begin Patch …\"}"}`
  — a V4A envelope, the same one Codex uses.
- `tool_result` `{tool: "apply_patch", ok?, files?, error?}`; FreeHand renders
  `ok: false` as failed and shows `error`. A failed call may instead journal a
  `tool_error`, and a refused or interrupted call no result at all.

## Goal

An `apply_patch` call whose result confirms it applied shows as canonical
`Write` / `Edit` / `MultiEdit` blocks, one per file, and lands in Files changed.
A rejected, failed, interrupted or result-less call stays a raw `apply_patch`
call with its error.

## Decisions

- **Share Codex's V4A parser** — move `parseApplyPatch`, `patchFileToolUse`
  and `patchFileStatus` out of `codex/normalize.ts` into
  `connectors/v4a-patch.ts` unchanged. Rejected: a second copy in the
  FreeHand connector, or importing one connector from another.
- **Applied = a `tool_result` with `ok` not `false` and no `error`.** That is
  FreeHand's own reading (`r.get("ok", True) is not False`) plus the error it
  would show. `tool_error`, `interrupt` and a missing result keep the raw call.
- **Fan out on the result, not the call.** The call is emitted raw and
  replaced in place by the canonical blocks when the confirming result
  arrives, so nothing has to be demoted afterwards. Ids follow Codex: the
  call id for one file, `<id>#<n>` for several, each with a per-file status
  result.
- **Paths as written in the patch.** Same as Codex; the result's `files` list
  is not guaranteed to be in patch order.
- **An apply_patch result is no longer read as a bash result** (it used to
  render `[exit 0, 0.0s]` and never an error); a failed one now carries
  `is_error` and its `error` text.

## Approach

1. Create `connectors/v4a-patch.ts` with the moved parser; import it in
   `codex/normalize.ts`.
2. In `freehand/normalize.ts`, keep the pending call's block; on an
   `apply_patch` `tool_result`, fan out or resolve as an error.
3. Synthetic fixture test in `freehand.integration.test.ts`: applied
   multi-file patch (add + update + delete) in Files changed and the thread;
   `ok: false`, `tool_error`, and result-less calls stay raw and out of
   Files changed.
4. Bump the index schema to v35 so indexed FreeHand sessions re-normalize.
5. CLAUDE.md FreeHand gotcha and one sentence in `docs/agents.md`.

## Files affected

- `packages/server/src/connectors/v4a-patch.ts` — new, moved code.
- `packages/server/src/connectors/codex/normalize.ts` — imports it.
- `packages/server/src/connectors/freehand/normalize.ts` — the mapping.
- `packages/server/test/freehand.integration.test.ts` — the fixture tests.
- `packages/server/src/db/schema.ts` — v35.
- `CLAUDE.md`, `docs/agents.md` — the FreeHand rule and user-facing note.

## Testing

`npm test` (Codex apply_patch tests guard the move), `npm run typecheck`,
lint. The new tests fail without the mapping.

## Risks / open questions

- The format is inferred from readers only; a result shape other than
  `ok`/`error` keeps reading as applied unless it says `ok: false`.
- A fork of a legacy session counts the copied edits twice in impact
  analytics: `electCanonicalEdits` dedups by `(uuid, tool_use_id)`, and
  FreeHand (like Codex) synthesizes both per session, so a fork copy never
  matches its original. Follow-up card, not fixed here.
