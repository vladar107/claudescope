# 0143 — Grok's remaining plugin sources, and what its plugins bring

- **Status:** done
- **Date:** 2026-12-29
- **PR:** [#219](https://github.com/vladar107/claudescope/pull/219)

## Context

[0142](./0142-grok-installed-and-repository-plugins.md) left these gaps. Each
rule below was checked by running `grok inspect --json` (1.0.116) in a throwaway
home, unless it says "docs".

## Goal

The Extensions page lists every plugin Grok finds, with the state Grok gives it
and the contents Grok loads from it, and lists the skills and subagents of the
enabled ones. Many plugins that link to one large folder read it once.

## Decisions

- **Every directory in a `plugins` folder counts** — linked ones and those that
  start with a dot too. A repository's `enabled` list still turns on only a
  plugin whose real path is inside the repository.
- **Claude Code's plugins are user plugins of Grok** — the ones in
  `~/.claude/plugins`, the installs in `installed_plugins.json`, and
  `plugins/<name>` or `external_plugins/<name>` of a known marketplace when
  `enabledPlugins` has a key for it. An install goes by the name in its key, the
  others by their manifest. Like `~/.claude.json`, they are read beside Grok's
  own home and only when `~/.grok` exists, or Claude Code alone would make Grok
  look installed. An install made only for one project has the scope `project`,
  as on Claude Code's own row.
- **One home plugin per name, in this order** — `~/.grok/plugins`,
  `~/.claude/plugins`, marketplaces, installs, Grok's registry, `paths`.
- **`enabledPlugins` switches any plugin by name**, also Grok's own and a
  repository's. `false` under any marketplace wins over `true`, and only a name
  (not an ID) in the user's own `enabled` wins over that `false`. With
  `[claude_compat] imported = true` the switches are ignored, the rows stay.
- **Config layers replace each other's lists, they do not merge** — from lowest
  to highest `managed_config.toml`, `config.toml`, `requirements.toml`, with the
  `/etc/grok` pair around them (docs: this machine has none). A repository's own
  lists do add to the result.
- **A repository's `[plugins].paths`** — relative paths start at the project
  root, and the plugin is on without being listed. A plugin of the home directory
  with the same name replaces it, and one outside the user's home directory is
  shown as off. A path that by its text lies outside both the home directory and
  the project is never looked at, since the repository wrote it.
- **The first manifest that exists decides everything** — in the order `plugin.json`,
  `.grok-plugin/`, `.claude-plugin/`, `.cursor-plugin/`. The shared
  `readPluginBundle` merges manifests and adds declared folders to the default
  ones; Grok does neither, so its contents get their own reader: a declared
  `skills`, `commands`, `agents`, `hooks` or `mcpServers` path replaces the
  default, and an inline `mcpServers` map adds to `.mcp.json`, which wins a name.
- **Nothing outside the plugin's own folder is loaded**, except subagents, whose
  folder is not read recursively. A linked skill folder or `SKILL.md` is checked
  before it is read.
- **A repository cannot make the scan long** — at most 200 plugins, each real
  manifest parsed once, each real path in their skill folders visited once, and
  2000 such paths per scan, 500 declared paths per manifest. The files in an
  `agents` folder are not limited, as in `.grok/agents`. Git stores a file once however many plugins hold it,
  so only a limit on their number helps. A skill linked under two names counts
  once, though Grok loads both, and an `agents` folder that several plugins link
  to is listed for the first one, as for Antigravity.
- **Plugin skills are listed as `plugin:folder`, commands as `plugin:name`,
  subagents as `plugin:agent`** — how Grok calls them; the frontmatter name of a
  skill is not used. A load can also be recorded under the bare folder name. That
  counts for the plugin's skill unless a bundled skill, one of the user's own
  (also in `~/.claude`, `~/.agents` and `~/.cursor`) or another plugin has the
  name. A skill whose path leaves no such trace, as a command file's, carries
  `usageUnknown`, as for Antigravity.
- **A `.mcp.json` of a plugin needs the `mcpServers` key** — Claude Code also
  reads a bare map, Grok ignores it.
- **A subagent needs a name and a description** — Grok skips it otherwise.
- **Claude Code's installs keep their marketplace's repository**, so that a skill
  has the same security verdict on both agents' rows.
- **Counting is separate from reading MCP servers and hooks** — the skills of
  every plugin were read three times per project. For Antigravity one scan also
  shares the contents of a real folder between its plugins. Grok needs no such
  sharing, since it loads nothing through a link out of the plugin.

## Approach

1. `extensions/config-files.ts`: `linkedSubdirsOf`. `skill-md.ts`: an `accepts`
   test, applied before a file is read. `project-extensions.ts`: export
   `descendInside`, take `firstToRead` from Antigravity.
2. `grok/plugin-config.ts` (new): the config layers and Claude Code's switches.
   `grok/plugins.ts`: the locations and the state. `grok/plugin-contents.ts`
   (new): skills, subagents, MCP servers, hooks and the row.
3. `grok/{extensions,skills,subagents,grok}.ts` use them.
4. `antigravity/{plugins,extensions}.ts`: split the row from the servers and
   hooks, and count a shared folder once.
5. Tests by a fresh test writer, `CLAUDE.md`, `verify`, review.

## Files affected

- `packages/server/src/connectors/grok/{plugins,plugin-config,plugin-contents,extensions,skills,subagents,grok}.ts`
- `packages/server/src/connectors/antigravity/{plugins,extensions,skills,subagents}.ts`
- `packages/server/src/connectors/{skill-md,project-extensions}.ts`,
  `claude-code/skills.ts`, `extensions/config-files.ts`
- `CLAUDE.md`

## Testing

`npm test` and `npm run typecheck`, with a planted secret in every new source in
`extensions-secrets.test.ts`. The rows are compared with `grok inspect` on the
same fixture home. Then `verify`, and timings of 20 Antigravity plugins that link to 300 skills and of a
Grok plugin whose links multiply one folder.

## Risks / open questions

- Not read, follow-up: marketplaces that a repository's `.claude/settings.json`
  adds through `extraKnownMarketplaces` (docs), and macOS MDM policy.
- Dismissing Grok's Claude import row also makes it ignore `enabledPlugins`
  (docs), but where it records that is not documented.
- An unsigned `~/.grok/requirements.toml` is ignored by Grok on a machine with an
  administrator's one (docs). The signature is not checked here, so both count.
- As in 0142, folder trust is not read.
- A load of a repository's own skill also counts for a home plugin's skill of the
  same name, as it already does for user skills.
- Skill files and folders whose name starts with a dot, and a skill inside another
  skill's folder, are not listed, though Grok loads them.
