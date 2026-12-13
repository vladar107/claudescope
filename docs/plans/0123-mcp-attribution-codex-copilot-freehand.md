# 0123 — Unused-MCP insights for Codex, Copilot and FreeHand

- **Status:** done
- **Date:** 2026-12-13
- **PR:** [#179](https://github.com/vladar107/claudescope/pull/179)

## Context

`unused-mcp` (plan 0121, footnote 6) works only for Claude Code and opencode:
their tool names carry the server, so `mcpToolPrefix` attributes each call to
a configured server. Codex, Copilot and FreeHand also record the server, but
their normalizers drop it, so the detector reports them as unavailable.

What the formats actually record, checked against real transcripts and the
published schemas:

- **Codex.** A direct call is a `function_call` whose `namespace` is
  `mcp__<server>` and whose `name` is the bare tool (the session's tool list
  declares `{ type: "namespace", name: "mcp__<server>" }`). A call made from
  the JavaScript `exec` custom tool (`tools.mcp__<server>__<tool>(…)`) leaves
  an `event_msg` `item_completed` with `item.type: "McpToolCall"`,
  `item.server` and `item.tool`, written between the `exec` call and its
  output.
- **Copilot.** `assistant.message` tool requests and `tool.execution_start`
  carry `mcpServerName` and `mcpToolName`; the start event's
  `mcpConfigServerName` is the configured key even on legacy events, where
  `mcpServerName` may be the display name (`@github/copilot-sdk`
  `session-events.d.ts`).
- **FreeHand.** Its only tool is bash; a server is reached with
  `freehand mcp call <server> <tool> '<json>'` (or
  `<python> -m freehand mcp call …`), optionally with `--timeout`.

Grok could not be verified: there is no Grok session on this machine or its
sync mirror. Antigravity has no MCP server list in Claudescope yet.

## Goal

`unused-mcp` runs for Codex, Copilot and FreeHand, attributing every MCP call
by its configured server name. Antigravity's Extensions page lists its MCP
servers.

## Decisions

- **One name shape, `mcp__<server>__<tool>`, for the three connectors.**
  Server and tool are reduced to `[A-Za-z0-9_-]` (others become `_`), the
  rule Codex itself applies to its namespaces, and one shared `mcpToolPrefix`
  (`mcp__<server>__`) applies the same reduction to the configured name, so
  both sides always agree.
- **A direct MCP call is renamed; a wrapped one goes to its own column.**
  Codex namespaced calls and Copilot MCP calls are the MCP call, so the
  canonical block takes the `mcp__…` name (the transcript shows the server,
  as Claude Code's does). A Codex `exec` script and a FreeHand bash command
  are wrappers: the block keeps its name and input, and the MCP calls it made
  go to a new `events.nested_tool_names` column. `tool_names` keeps exactly
  one entry per `tool_use` block, so tool-call counts, the tool breakdown and
  the positional reads in `interrupts`/`denied-calls` are unchanged.
  `unused-mcp` reads both columns. Rejected: appending the nested names to
  `tool_names`, which would count one wrapper call as two.
- **Codex `McpToolCall` items attach to the latest open `exec` call, else
  the latest yielded one.** A script that outlives its call returns `Script
  running with cell ID <n>` and keeps calling tools; it stays running until a
  `wait` on that cell reports it finished (8 of the 108 local items land
  this way, before or during the `wait`). An item with neither is skipped, so
  a direct namespaced call is not counted again. A direct call running beside
  a script could be credited twice; `unused-mcp` only asks whether a server
  was called, so that cannot produce a wrong finding. All 108 local items are
  attributed.
- **Servers with identical prefixes are all credited.** The shared prefix
  ignores `server.plugin` (where Codex and Copilot put a plugin's server in
  the name is unverified), so a user server and a plugin server of the same
  name share a prefix; `callsPerServer` credits both rather than reporting
  one unused.
- **Copilot prefers `tool.execution_start`.** Its `mcpConfigServerName ??
  mcpServerName` names the configured key; the request's `mcpServerName` is
  the fallback for a call that never started (denied).
- **Grok stays unavailable**, recorded as unverified; no guess at its shape.
- **Antigravity gets `mcpServers()` only**, from
  `<antigravityHome>/config/mcp_config.json` (`mcpServers` map, `serverUrl`
  for remote servers), plus its `mcp` harness target. Its transcripts' MCP
  call shape is unknown, so the detector stays unavailable for it.
- **FreeHand's `mcp` harness target names `mcp_servers`**, the key FreeHand
  reads; it said `mcpServers`.
- **Schema v33** (CLA-37 takes v32): rows must be re-normalized, and the
  `events` table gains `nested_tool_names`.

## Approach

1. `connectors/tool-names.ts`: `mcpToolName(server, tool)`,
   `mcpToolPrefix(server)`, `nestedToolNamesCsv`; the `nested_tool_names`
   column in `schema.ts`, `canonical.ts`, the Claude Code projection and
   `loadFile`'s staging select.
2. Codex normalizer: rename namespaced `mcp__` function calls; collect
   `McpToolCall` items per open `exec` call into the parsed session and pass
   them to `nestedToolNamesCsv`, following yielded scripts by cell ID.
3. Copilot normalizer: collect the server per `toolCallId` in pass 1; rename
   MCP requests.
4. FreeHand normalizer: parse `freehand mcp call` out of Bash commands into
   `nested_tool_names`.
5. `unused-mcp`: read both columns; credit every server sharing a prefix.
6. Connectors: `mcpToolPrefix` on Codex, Copilot, FreeHand; move them to
   `MCP_INVOCATION_SIGNAL`. Antigravity `mcpServers()` and `mcp` target.
7. Tests: an `mcpCall` signal fixture per declared TypeScript connector and a
   rule test that the normalizer's `tool_names` match the connector's own
   prefix; Codex wrapper/namespace and FreeHand command-shape cases; the
   Antigravity entry in `extensions-secrets.test.ts`; an end-to-end FreeHand
   case in `insights.integration.test.ts`.

## Files affected

- `packages/server/src/connectors/tool-names.ts` — name helpers, nested calls.
- `packages/server/src/db/schema.ts`, `connectors/canonical.ts`,
  `connectors/claude-code/claude-code.ts`, `data/index.ts` — the column.
- `packages/server/src/data/insights/unused-mcp.ts` — reads both columns.
- `packages/server/src/connectors/{codex,copilot,freehand}/normalize.ts` — projection.
- `packages/server/src/connectors/{codex,copilot,freehand}/*.ts` — `mcpToolPrefix`.
- `packages/server/src/connectors/antigravity/{antigravity,extensions}.ts` — `mcpServers()`.
- `packages/server/src/data/agent-capabilities.ts` — signal sets.
- `packages/server/test/connector-fixtures/*`, `connector-mcp-signal.test.ts`,
  `extensions-secrets.test.ts`, `insights.integration.test.ts`,
  `insights-units.test.ts`.

## Testing

`npm test`, `npm run typecheck`. The rule test fails if a declared connector's
normalizer stops naming the server in its prefix's shape.

## Risks / open questions

- Grok's MCP tool-name shape is still unverified (no session available).
- Antigravity's MCP call shape in transcripts is unknown; attribution is a
  follow-up once a session with an MCP call exists.
- Codex's legacy direct calls (before namespaces) are not attributed, and no
  namespaced direct call exists in the local history (only its declaration);
  the namespaced path follows the declared shape.
- FreeHand: a server name with spaces in a hand-edited config is not matched
  (`freehand mcp add` forbids it), and `freehand mcp call` quoted inside an
  `echo` is counted as a call.
