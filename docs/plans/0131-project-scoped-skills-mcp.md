# 0131 — Project-scoped skills and MCP servers

- **Status:** done
- **Date:** 2026-12-22
- **PR:** [#188](https://github.com/vladar107/claudescope/pull/188)

## Context

The extensions view read agent home directories only
([0088](./0088-skills-inventory.md) left project scope out by design). Skills
and MCP config kept in a repository were invisible: a skill used from a repo
showed up only as "Used but not installed globally".

The December 2026 skills.sh malware campaign installed into project
directories (`.agents/skills`, `.claude/skills`), so an inventory that stops
at the home directory misses the main path. This is the first step of the
extension verdicts work; the verdict column itself comes later.

## Goal

Skills and MCP servers kept in a repository are listed per agent and per
project, with usage counted for that project alone.

## Decisions

- **Known projects only** — the scan covers the distinct local-machine
  `project_cwd` values already in the index, at the project root. No directory
  walk, no new setting, no remote-machine projects (their files are not on this
  disk). Rejected: walking the home directory for repositories.
- **Connector hooks, not a shared path list** — `projectSkills(dir)` and
  `projectMcpServers(dir)` on `AgentConnector`, so per-agent paths stay behind
  the connector seam. Each path was checked against the agent's docs; paths
  seen only in vendor source (`.codex/skills`, Grok's `.cursor` compat files)
  are left out.
- **Root only** — several agents also read parent directories or nested
  copies. The listing says "kept in this repository", not "active".
- **Usage per project** — a project skill counts the sessions of its own
  project, so the same name in two repositories does not share a number.
  A home skill still counts every session. The "unlocated" list is computed per
  project for the same reason.
- **No new route** — `/api/skills` gains `AgentSkills.projects` and
  `/api/extensions` gains project MCP rows with a `projectRef`; the project
  page filters both. Rejected: a per-project endpoint that would repeat the
  same disk reads.
- **Detected agents only** — a project row is read only for an agent that is
  set up on this machine. A repository's `.mcp.json` must not make Copilot
  appear when Copilot is not installed.
- **Repo paths are untrusted** — an in-repo config is read only when it is a
  regular file up to 1 MiB, since a committed link to a device or FIFO would
  hang the synchronous read. pi's recursive skill scan does not follow a
  directory link out of the project; a direct skill link still resolves.
- **Skills and MCP first** — subagents, hooks and plugins in a repository are
  a follow-up.

## Approach

1. Shared types: `SkillOrigin` gains `project`; `ProjectRef`, `ProjectSkills`,
   `InstalledMcpServer.projectRef`.
2. `data/local-projects.ts`: local `project_cwd`s that still exist on disk.
3. Connector hooks through `connectors/project-extensions.ts`.
4. `data/skills.ts`: project entries, per-project usage, per-project unlocated.
   `data/extensions.ts`: project MCP rows through `mcpServersFrom`.
5. Web: "Projects" section on the agent Skills tab, a Scope column on the MCP
   tab, an Extensions tab on the project page.

## Files affected

- `packages/shared/src/api.ts` — the types above.
- `packages/server/src/connectors/types.ts`, `project-extensions.ts`, each
  connector — the two hooks.
- `packages/server/src/data/{local-projects,skills,extensions}.ts`,
  `routes/extensions.ts`.
- `packages/web/src/pages/extensions/*`, `pages/browse/ProjectLayout.tsx`,
  `App.tsx`.
- `CLAUDE.md` — the home-only rule becomes the known-projects rule.

## Testing

`npm test` and `npm run typecheck`. New cases: a project directory that is
gone, a project skill dir linked to a home skill, one name in two projects, a
remote machine's project, a secret in every in-repo MCP source shape.
`verify` against sandboxed fixtures for the three pages.

## Risks / open questions

- Most agents gate repo config behind folder trust or per-server approval,
  which lives in home-dir state this change does not read. The UI says so.
- `/api/skills` and `/api/extensions` read disk per request, now once per
  project per agent.
- A home skill and a project skill of the same name both count the project's
  sessions: which one the agent loaded is not recorded.
- Pre-existing home-directory gaps found while checking paths (opencode's V2
  `mcp.servers` key, pi's `mcp.json`, `~/.agents/skills` for Copilot, Grok and
  Junie) are not part of this change.
