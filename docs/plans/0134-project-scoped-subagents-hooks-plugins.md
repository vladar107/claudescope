# 0134 — Project-scoped subagents, hooks and plugins

- **Status:** done
- **Date:** 2026-12-23
- **PR:** [#192](https://github.com/vladar107/claudescope/pull/192)

## Context

[0131](./0131-project-scoped-skills-mcp.md) made skills and MCP servers kept
in a repository visible and left subagents, hooks and plugins for a follow-up.
A subagent defined in a repository still shows as "Used but not defined
globally", and a hook that a repository runs on every tool call is not listed.

## Goal

Subagent definitions, hooks and plugins kept in a repository are listed per
agent and per project, under the same rules as 0131.

## Decisions

- **Three more connector hooks** — `projectSubagents`, `projectHooks` and
  `projectPlugins` next to `projectSkills`. Every location below was checked
  against the agent's own documentation on 2026-12-23:

  | Agent | Subagents | Hooks | Plugins |
  | --- | --- | --- | --- |
  | Claude Code | `.claude/agents/**` | `.claude/settings.json`, `settings.local.json` | `enabledPlugins` in both |
  | Codex | `.codex/agents/*.toml` | `.codex/hooks.json`, `.codex/config.toml` | `[plugins]` in `.codex/config.toml` |
  | Copilot | `.github/agents` | `.github/hooks/*.json`, `.github/copilot/settings.json` and `settings.local.json`, Claude Code's two files | `enabledPlugins` in the same settings files |
  | opencode | `.opencode/agents`, `agent`, config `agent` | — | `.opencode/plugins`, `plugin`, config `plugin` |
  | pi | `.pi/agents/**` | — | `.pi/settings.json` packages, `.pi/extensions` |
  | Junie | `.junie/agents`, one level of subdirectories | — | `.junie/extensions.json` |
  | Grok | `.grok/agents` | `.grok/hooks/*.json`, `.claude/settings.json` | `.grok/plugins`, `[plugins]` in `.grok/config.toml` |
  | Antigravity | `.agents/agents`, one level | `.agents/hooks.json` | `.agents/plugins` |

- **Left out on purpose** — Junie's repository hooks (Junie ignores them
  unless told otherwise on the command line) and its bare `.agents/`
  directory (it would list every Markdown file there as a subagent).
  FreeHand documents no
  repository-level hooks, plugins or subagents.
- **A plugin row states the project's switch** — one row per
  `name@marketplace`, from the file that wins (a local file over a shared one),
  marked enabled or disabled for this project. Contents and version come from
  the copy installed on this machine: for Claude Code the install made for this
  project, then one made for no project, never another project's. Without such
  a copy the row says so. At most 500 switches are read per project, since each
  costs a look at the installed copy. The plugin's own hooks and servers are
  counted, not repeated, since its home row already lists them. The overview
  card counts distinct installed plugins, not switches.
- **A plugin kept in the repository lists what it brings** — Grok's
  `.grok/plugins/<name>` and Antigravity's `.agents/plugins/<name>` have no
  home row, so their hooks and MCP servers appear as project rows with the
  plugin named.
- **"Not committed" is read from the file name** — `*.local.json` is
  machine-local by each agent's convention. Git is not asked.
- **Usage per project** — as for skills: a project definition counts its own
  project's sessions, and "used but not defined" is decided per project.
- **Repo files are untrusted** — agent definitions, hook files, plugin
  manifests and plugin command files are read only as regular files up to
  1 MiB. The agent and bundle readers are shared, so this also
  holds for home files. A recursive scan enters each real directory once and
  never one above the scanned directory, since committed links can form loops;
  a scanned directory that links to the project root is not walked at all.
  Redaction is linear, and a command over 16 KiB is shown as `•••`: two of its
  patterns were quadratic, so one long word could block the server.
- **The agent's own home config is not a project** — a project file whose real
  path is one of that agent's home config files is skipped, also through a
  link. Another agent reading it is a real project row: with the home
  directory indexed, Copilot does load Claude Code's settings there.
- **Copilot needs two parsers** — its own files hold flat handlers, Claude
  Code's files nest them. Only the documented `{"hooks": …}` form is read.
- **Definitions are deduplicated by file and name** — opencode defines several
  agents in one config file, and deduplicating by file alone kept only the
  first of them. This also fixes the home listing.

## Approach

1. Shared types: `AgentSubagents.projects`, `InstalledHook.projectRef` and
   `uncommitted`, `InstalledPlugin.projectRef`, `uncommitted`, `installed`.
2. Connector helpers in `project-extensions.ts` and
   `extensions/plugin-toggles.ts`; the three hooks per connector. Home readers
   take a directory where the repository layout is the same.
3. `data/project-usage.ts`: the per-project usage query, shared by skills and
   subagents. `data/subagents.ts` and `data/extensions.ts` merge project rows.
4. Web: Scope column on the Subagents, Hooks and Plugins tabs; three sections
   on the project page.
5. Tests by a fresh test writer, `CLAUDE.md` rules, `verify`, review.

## Files affected

- `packages/shared/src/api.ts`
- `packages/server/src/connectors/` — `types.ts`, `project-extensions.ts`,
  `agent-md.ts`, `skill-md.ts`, `plugin-skills.ts`, `extensions/`, each
  connector.
- `packages/server/src/data/{subagents,extensions,skills,project-usage}.ts`
- `packages/web/src/pages/extensions/*`
- `CLAUDE.md`, `packages/server/test/`

## Testing

`npm test`, `npm run typecheck`, and `verify` against sandboxed fixtures. New
cases: exact in-repo locations per connector, a FIFO or device as an agent,
hook or manifest file, a directory link out of the project, local over shared
plugin switches, a plugin that is not installed, one agent name in two
projects, a home directory indexed as a project, a remote machine's project, a
secret in every new source shape.

## Risks / open questions

- `disableAllHooks` is not applied: a listed hook is configured, not
  necessarily running. The home listing has the same limit.
- A symlinked definition file is followed, as it is in the home directory.
- Most agents gate repository config behind folder trust, which is not read.
