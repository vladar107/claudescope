# 0140 — Unused-MCP insights for Grok and Antigravity

- **Status:** done
- **Date:** 2026-12-27
- **PR:** [#212](https://github.com/vladar107/claudescope/pull/212)

## Context

Plan 0123 left `unused-mcp` unavailable for Grok and Antigravity, because no
session with an MCP call existed to check their formats. Sessions recorded for
this plan (grok 1.0.116 and the `agy` CLI, calling a local test server) show:

- **Grok.** The model calls a wrapper, `use_tool`, in one of three forms:
  `{ tool_name: "<server>__<tool>", tool_input }`,
  `{ tool_name, tool_input_file }`, or `{ file }`, where the target is only in
  that file. `updates.jsonl` repeats the target of every executed call as
  `rawOutput: { type: "MCP", server_name, tool_name }`. A plugin's server keeps
  its plain name.
- **Antigravity.** The model calls `call_mcp_tool` with `ServerName`,
  `ToolName` and `Arguments`. User and project servers keep the configured
  name; a plugin's server is `<plugin directory>_<server>`, whether the plugin
  is in the repository or in `~/.gemini/config/plugins`.

## Goal

`unused-mcp` runs for Grok and Antigravity and credits every MCP call to its
configured server.

## Decisions

- **The wrapper call is renamed to `mcp__<server>__<tool>`** and shows the MCP
  tool's own arguments, like Copilot's. Each wrapper call is exactly one MCP
  call and does nothing else, so `tool_names` keeps one entry per call.
  Rejected: `nested_tool_names`, which is for wrappers that do other work
  (Codex `exec`, a FreeHand bash command) and would hide the server in the
  transcript and the tool breakdown.
- **Grok's `{ file }` form takes its target from `updates.jsonl`.** Without
  that record the call stays a raw `use_tool`. The file itself is never read:
  it may have changed since. The record names the server of any other wrapper
  too.
- **Antigravity has its own `mcpToolPrefix`**, which adds the plugin's
  directory name. With the shared one, every plugin server would be reported
  unused.
- **Schema v42**, so indexed sessions are normalized again.

## Approach

1. Grok and Antigravity normalizers: rename the wrapper calls.
2. Connectors: `mcpToolPrefix`, `mcpInvocation: true`.
3. Tests: an `mcpCall` fixture per connector, Grok's file forms, Antigravity's
   plugin servers, the golden fixtures.

## Files affected

- `packages/server/src/connectors/grok/{normalize,grok}.ts`
- `packages/server/src/connectors/antigravity/{normalize,antigravity,extensions}.ts`
- `packages/server/src/data/agents/capabilities.ts`
- `packages/server/src/db/schema.ts`
- `packages/server/test/`: signal and golden fixtures, `connector-mcp-signal.test.ts`

## Testing

`npm test`, `npm run typecheck`, and both normalizers run over the recorded
sessions.

## Risks / open questions

- Grok's docs describe a separate "daemon route" that calls MCP tools through
  `CallMcpTool` or `host.mcp` inside an `Execute` cell. No such session was
  available: `CallMcpTool` is attributed only if `updates.jsonl` holds the same
  record for it, and calls made inside an `Execute` cell are not.
- `grokMcpServers()` does not read whether a home plugin is enabled, so
  `unused-mcp` can name the server of a plugin that is off.
- The Antigravity desktop app's shape was not checked, only the CLI's.
