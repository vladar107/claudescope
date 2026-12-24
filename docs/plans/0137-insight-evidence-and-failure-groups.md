# 0137 — Insight evidence links and failure groups

- **Status:** done
- **Date:** 2026-12-24
- **PR:** [#208](https://github.com/vladar107/claudescope/pull/208)

## Context

Two bugs in 0.33.0:

- A link to a failed tool call opened the start of the session. The index stores
  the uuid of the message that holds the `tool_result`, but `assembleThread`
  merges that message into the calling turn and drops it.
- `repeated-tool-error` grouped failures by one line of output alone, and used
  the last line when none looked like an error, so unrelated commands shared a
  finding.

## Goal

A tool-result uuid opens the turn that made the call, in the CLI, MCP and web,
also inside a subagent. A finding holds failures of one tool with one error line.

## Decisions

- **Turns carry `resultUuids`** — the index and links keep the uuids they have,
  so no rebuild is needed. Rejected: storing the calling uuid in the index.
- **The tool comes from the parent row at query time** — in a local index of
  4,049 failures, 2 had a parent row with calls to different tools. Those name
  every tool of the turn ("Bash or Read"). Rejected: a new events column, which
  forces a rebuild.
- **No error line means no finding** — output without a line that looks like an
  error, a bare exit code or a lone header (`Traceback …`, `FAIL`) is skipped.
  "does not exist", "no matches found", "could not" and `ECONNREFUSED` now count
  as errors, because only the old last-line fallback caught them.

## Approach

1. `assembleThread` records the uuids of merged results; `findTurnIndex` looks
   a uuid up by turn first, then by merged result.
2. `resolveWindow` and the web page's hash handling use it.
3. The web page opens the run that holds the target turn and keeps the turn in
   place while lazy turn heights settle.
4. `repeated-tool-error` adds the tool to the group key and the title.

## Files affected

- `packages/shared/src/thread.ts` — `resultUuids`, `findTurnIndex`.
- `packages/server/src/data/sessions/{parser,window}.ts` — record and resolve.
- `packages/server/src/data/insights/{error-signature,repeated-tool-error}.ts`
- `packages/web/src/pages/session/{hashAnchor.ts,SessionPage.tsx}`

## Testing

- `npm test`, `npm run typecheck`.
- Against a copy of a real index: 84 of 84 evidence links resolve, 5 before.
- In a browser: links to a result in a late turn and inside a subagent run.

## Risks / open questions

- A tool's own message with no error wording forms no finding, for example
  Claude Code's "This agent is isolated in the worktree".
- Two commands of one shell tool that print the same error line still share a
  finding, such as several `ls` calls on missing paths.
