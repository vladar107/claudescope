# Agent access

Five ways to let a coding agent, or you, query Claudescope's index: an MCP
server, a Claude Code and Codex plugin, Raycast, a herdr plugin, and the
[CLI](cli.md).

## MCP server

Claudescope doubles as an MCP server, so a coding agent can query its own
history — "have I hit this error before?", "what did we decide last month?":

```bash
claude mcp add claudescope -- claudescope mcp
```

`claudescope mcp` speaks MCP over stdio and starts the background server on
first use if it isn't already running. Tools: `search_transcripts` (full-text
search that lists each session once, with its best match), `list_sessions` / `list_projects` (compact listings),
`get_session` (a windowed Markdown slice of one session — pageable, tool
payloads truncated), `get_analytics` (token/cost aggregates, or tool/skill call
counts), `get_insights` (ranked findings on how one harness is used,
leaked credentials included, masked), `get_corrections` (messages in which the
user corrected one harness, and what it did just before), and
`get_memory` (instruction files + distilled agent memory). Output is
plain text sized for an agent's context window; pass `redact: true` to mask home
paths and likely secrets. With [sync](sync.md), `search_transcripts`,
`list_sessions` and `get_analytics` take a `machine` (id or name) to keep one
machine's sessions. Agent memory is not synced, so a search with `scope` `memory`
or `all` on another machine returns no memory hits and says so.
Everything stays read-only and on localhost.

## Claude Code and Codex plugin

For a plugin path that needs no MCP registration, install the repository's
shared plugin (the `claudescope` CLI must already be on `PATH`). In Claude Code:

```text
/plugin marketplace add vladar107/claudescope
/plugin install claudescope@claudescope
/reload-plugins
```

In Codex:

```bash
codex plugin marketplace add vladar107/claudescope
codex plugin add claudescope@claudescope
```

The shared `/claudescope:history` (Claude Code) or `$claudescope:history`
(Codex) skill teaches the model when to use the read-only query CLI for prior
solutions, decisions, session inspection, usage analytics, and dated work
digests. A second skill, `optimize`, runs `claudescope insights` and
`claudescope corrections` for the harness and reports evidence-backed changes to
its config and usage, which it never applies itself. The history skill keeps
searches and session windows narrow; transcript results enter the current conversation context. The plugin is the minimal setup, while
`claudescope mcp` remains the structured, typed option for MCP-capable clients.
The plugin also ships a small `SessionStart` hook that fires only after a
context compaction and injects the command to read the pre-compaction
transcript; see the [plugin guide](../plugins/claudescope/README.md) for its
behavior, opt-out, and local development.

## Raycast

<a href="https://www.raycast.com/vladar107/claudescope"><img src="https://www.raycast.com/vladar107/claudescope/install_button@2x.png?v=1.1" height="64" alt="Install Claudescope from the Raycast Store"></a>

On macOS, the [Raycast extension](https://www.raycast.com/vladar107/claudescope)
searches the sessions Claudescope has indexed and opens the exact matching
message in the web app. Commands: **Search ClaudeScope**, **ClaudeScope Recent
Sessions**, and **Open ClaudeScope**. It needs Claudescope 0.17.0 or later on
`PATH`; if it can't find the executable, set its absolute path in the extension
preferences.

## herdr

The [herdr plugin](../plugins/herdr/README.md) adds three actions to
[herdr](https://herdr.dev) panes: open the focused pane's agent session in
Claudescope, search past sessions from every agent and resume one in a split,
and show the project's cost. Install it with
`herdr plugin install vladar107/claudescope/plugins/herdr`; the install binds
them to `prefix+i`, `prefix+f`, and `prefix+m` (the plugin README shows how to
change that). It needs a Claudescope with the `resolve` command and `jq`;
`fzf` is optional.
