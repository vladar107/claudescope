# 0135 — Home-directory extension sources the connectors missed

- **Status:** done
- **Date:** 2026-12-23
- **PR:** [#191](https://github.com/vladar107/claudescope/pull/191)

## Context

Checking each agent's docs for [0131](./0131-project-scoped-skills-mcp.md)
turned up home-directory sources that no connector read. Each one was checked
again here, against the vendor docs and, where the CLI is installed, against
what it ships: opencode 1.18's config converter, pi 1.1.0's
`extensions/mcp/config.js`, the guides inside the `agy` 1.5.25 binary, and
Junie 26.9's bundled docs. Copilot and Grok were checked in their docs only.

## Goal

The Extensions page lists what these agents load from the home directory, and a
V2 opencode config no longer shows a server named `servers`.

## Decisions

- **opencode: one merged map** — V2 keeps servers under `mcp.servers` beside a
  `timeout` object, V1 directly under `mcp`, and opencode accepts both in one
  file. Both are read and the V2 entry wins a name clash. `servers` or
  `timeout` with a scalar `type` or `enabled` is a V1 server of that name, the
  same test opencode applies. Plugin entries may be a string, a V1
  `[spec, options]` pair or a V2 `{ package, options }`; options are never
  read out.
- **pi: overrides are not servers** — an entry without `command`, `url` or
  `type` only changes a server defined elsewhere, so it gets no row. pi stays
  without an MCP usage signal: by default its MCP tools run inside a `codemode`
  script, so a count of direct calls would read as "never used".
- **Antigravity plugins get their own reader** — the file names
  (`mcp_config.json`, root `hooks.json`), the hook shape (keyed by hook name)
  and the enabled state (`config.json`, then the manifest's `disabled`) all
  differ from the shared Claude-style bundle. A manifest with an Agent Plugins
  `$schema` uses that standard's `mcp.json` and hook shape. Rejected: more
  options on `readPluginBundle`.
- **A disabled Antigravity plugin keeps its row, not its skills** — agy loads
  nothing from it, and a skill or subagent row cannot say it is off: the unused
  skills insight would count it as offered in every session. Its MCP servers
  and hooks stay, marked disabled. Linked plugin directories are followed,
  since agy installs some that way.
- **Grok reads `.mcp.json` and `.cursor/mcp.json` in a repository** — now
  documented for the CLI, together with the `[compat.<vendor>] mcps = false`
  switch, which is honoured. As in 0131, a row means "kept in this repository",
  not "active".
- **Still left out** — `.codex/skills` and Grok's `.cursor/skills` in a
  repository: neither vendor documents them.

## Approach

1. `~/.agents/skills` for Copilot, Grok, Junie and Antigravity.
2. opencode server map and plugin entries, shared by the home and in-repo
   readers through `projectMcpFrom`.
3. pi `mcp.json`, home and in-repo.
4. Grok subagent definitions and in-repo compat files.
5. Antigravity hooks and plugins, with plugin skills and subagents.

## Files affected

- `packages/server/src/connectors/{antigravity,copilot,grok,junie,opencode,pi}/`
- `packages/server/src/connectors/extensions/hooks.ts` — `antigravityHooks`,
  `agentPluginHooks`.
- `packages/server/src/connectors/project-extensions.ts` — `projectMcpFrom`.

## Testing

`npm test` and `npm run typecheck`. New cases: V1, V2 and mixed opencode
configs, a V1 server named `servers`, pi overrides, both Antigravity plugin
formats and the enabled state, Grok's compat switch, and a planted secret in
every new source. Then `verify` against sandboxed fixtures.

## Risks / open questions

- opencode's V2 `agents` key and Grok's `~/.claude.json` servers are the same
  kind of gap, not named in this work; follow-up.
- Antigravity's `plugins.json` and `skills.json` manifests, which register
  directories elsewhere, are not followed.
