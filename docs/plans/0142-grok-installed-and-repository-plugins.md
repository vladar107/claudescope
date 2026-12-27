# 0142 — Grok installed plugins, and plugins kept in a repository

- **Status:** done
- **Date:** 2026-12-27
- **PR:** [#216](https://github.com/vladar107/claudescope/pull/216)

## Context

[0141](./0141-extension-sources-and-switches.md) left these gaps. Each Grok rule
below was checked by running `grok inspect --json` (1.0.116) in a throwaway home.

## Goal

The Extensions page lists the plugins Grok installed and those from every
configured path, and shows home and repository plugins under the name Grok's
switches use, with the state Grok gives them. The skills and subagents of an Antigravity plugin kept
in a repository are listed. A large `SKILL.md` no longer blocks the server.

## Decisions

- **Installed plugins come from `installed-plugins/registry.json`** — Grok
  ignores a folder the registry does not name. An entry has a `path` and, per
  plugin, an optional `subdir`. They have the scope `user`: off until enabled,
  which `grok plugin install` does itself.
- **One home plugin per name** — `~/.grok/plugins` first, then the registry in
  key order, then `[plugins].paths`. Grok lists only the winner, even one that is
  off. In a repository `.grok/plugins` comes before `.claude/plugins`.
- **`[plugins].paths` expands `~`, `$HOME` and `${HOME}`** — other variables
  belong to Grok's process and such an entry is skipped, as is a relative path,
  which Grok did not load.
- **A row needs a name Grok accepts** — 1 to 64 lowercase letters, digits and
  inner hyphens, from the first manifest that exists. With another name, or none,
  in that manifest Grok loads nothing, so there is no row. Without a manifest the
  directory name counts, with other characters turned into hyphens, if the
  directory holds anything a plugin can bring. This also keeps free text of a
  repository out of the name.
- **A path outside the user's home directory shows as disabled** — the ticket
  says Grok loads it. Grok lists it as `enabled, untrusted` and loads nothing
  from it, and there is no command to trust it.
- **A repository's `.claude/plugins` is read too** — its `enabled` list also
  covers that folder, so those plugins showed as "not installed".
- **A repository plugin is off until enabled** by the home config or by the
  repository's own, by name or by `project/<hash>/<name>`; `disabled` in either
  wins. The repository's `enabled` counts only for a plugin whose real path is
  inside the repository.
- **A repository's `enabled` entry that names a home plugin gets no row** — it
  has no effect and the home row has the real state. An entry that names no
  known plugin stays as "not installed"; a `disabled` entry stays too, since it
  does turn a home plugin off in that project.
- **Folder trust is not read** — in an untrusted folder Grok ignores the
  repository's `enabled` list. The rows show the state in a trusted folder, as
  the other Grok project rows do.
- **Frontmatter is read from the first 16 KB of a file** — a size limit alone
  does not help: 300 links to a file just under 1 MB cost the same. Subagent and
  command files use the same reader. A longer frontmatter counts as none; the
  longest of 1146 real ones was 9 KB. The 300 links now take 0.2 s, not 10 s.
- **Paths that a plugin manifest names are bounded** — at most 500, each real
  folder once. For an Antigravity plugin kept in a repository they must also
  resolve inside it, as in 0141, since they now lead to listed skills, and a
  folder that several of its plugins link to is listed for the first one.

## Approach

1. `extensions/config-files.ts`: `readHead`, used by `skill-md.ts` and
   `agent-md.ts`.
2. `grok/plugins.ts` (new): locations, names and switches, moved out of
   `grok/extensions.ts`, plus the registry, paths and repository rules.
3. `antigravity/skills.ts` and `subagents.ts`: add the enabled plugins of
   `antigravityRepoPlugins`, with origin `plugin`.
4. Tests by a fresh test writer, the `CLAUDE.md` rules, `verify`, review.

## Files affected

- `packages/server/src/connectors/grok/{plugins,extensions}.ts`
- `packages/server/src/connectors/antigravity/{manifests,plugins,skills,subagents}.ts`
- `packages/server/src/connectors/{skill-md,agent-md,plugin-skills,types}.ts`,
  `extensions/{config-files,plugin-toggles}.ts`
- `CLAUDE.md`

## Testing

`npm test` and `npm run typecheck`, with a planted secret in every new source in
`extensions-secrets.test.ts`. Then `verify` against sandboxed fixtures.

## Risks / open questions

- Not read, follow-up: linked folders in `~/.grok/plugins` and `.grok/plugins`,
  a repository's own `[plugins].paths`, the plugins of Claude Code, and the
  `[plugins]` lists of `managed_config.toml` and `requirements.toml`, all of
  which Grok also uses.
- The skills and subagents of Grok's plugins are counted but not listed, in the
  home directory and in a repository; follow-up.
- A Grok plugin row reads its contents and description from the Claude Code,
  Codex and plain manifests, not from `.grok-plugin/` or `.cursor-plugin/`;
  follow-up. Default folders are read in every case.
- The counts on the rows of many repository plugins that link to one large
  folder still read it once per plugin; follow-up.
