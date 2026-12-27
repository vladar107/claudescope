# 0141 — Antigravity repository manifests and CLI skills, Grok's Cursor servers and plugin switches

- **Status:** done
- **Date:** 2026-12-27
- **PR:** [#214](https://github.com/vladar107/claudescope/pull/214)

## Context

[0139](./0139-extension-config-gaps.md) left four sources unread. Each rule
below was checked by running the installed CLI in a throwaway home:
`grok inspect --json` (1.0.116) and `agy agents` in a trusted folder (1.6.4).
`agy` lists skills only when signed in, so the `skills.json` and CLI skill
folder rules come from its docs, which give both manifests one schema.

## Goal

The Extensions page lists what a repository's `.agents/plugins.json` and
`.agents/skills.json` register, the skills in Antigravity's CLI folders and the
servers Grok loads from `~/.cursor/mcp.json`. A Grok plugin that is off, and
what it brings, shows as off.

## Decisions

- **A repository manifest reaches only into its repository** — `agy` drops an
  entry, an inherited manifest or a linked item whose real path is outside the
  repository root (the nearest parent with `.git`, else the project). A
  relative path starts at the project and falls back to the repository root;
  unlike in the home manifest, a relative `inherits` works. A path is judged by
  its text before the disk is touched. A home directory kept in git is not
  taken as the root, though `agy` does so. Files inside an item follow the rule
  of 0134 for default folders: a linked one is read.
- **Only the project's own `.agents/` is read** — `agy` also reads those of the
  parent directories; no connector here walks up.
- **Reading a repository manifest is bounded** — 500 entries per
  list, and 500 patterns, 10 manifests and 2000 candidate directories per scan,
  and 1 MB per registered `SKILL.md`. Without that a 1 MB manifest can name one large folder
  thousands of times and block the server. The home manifests share the code
  and so the limits.
- **Home switches reach repository plugins** — `config.json` and the home
  manifest's `exclude` turn off a repository's plugin or skill too, and the
  first of two plugins with one name wins, the default folder first. The
  reverse, a repository's `exclude` hiding a home plugin inside that project,
  has no place in a home row and is not shown.
- **Skills in the CLI folders hide nothing** — they win a name conflict only
  in the CLI. The Antigravity app does not read them and still loads the
  other copy, so both rows stay. `exclude` does not apply to them. Gemini CLI
  uses `~/.gemini/skills` too, so both folders are read only where
  `~/.gemini/antigravity-cli` exists.
- **A registered repository skill can have unknown usage**, as in 0139.
- **Cursor's servers follow the rules for Claude Code's** — only with a
  `~/.grok`, only the `mcpServers` key, off with `[compat.cursor] mcps = false`
  and with `disabled_mcp_servers`. A name goes to `config.toml`, then Claude
  Code, then Cursor. The `GROK_CURSOR_MCPS_ENABLED` variable belongs to Grok's
  own process and is not seen.
- **A plugin in `~/.grok/plugins` is off until enabled, one from
  `[plugins].paths` is on until disabled**, and `disabled` wins. One found in
  both places counts as the first. An entry is
  the plugin's name or its ID, `<user|config>/<first 8 hex digits of the
  SHA-256 of its real path>/<name>`. The name comes from the first of
  `plugin.json`, `.grok-plugin/`, `.claude-plugin/` and `.cursor-plugin/`, and
  is the directory's only without a manifest.
- **An off plugin keeps its rows, marked disabled**, as for the other agents.

## Approach

1. `grok/extensions.ts`: a generic reader for the two compat files, and the
   switch passed to `readPluginBundle`.
2. `antigravity/manifests.ts`: one bounded walk over a manifest, with the home
   and repository path rules as its parameters.
3. `antigravity/plugins.ts` and `skills.ts` use it for the project hooks; the
   skill reader adds the two CLI folders.
4. Tests by a fresh test writer, the `CLAUDE.md` rules, `verify`, review.

## Files affected

- `packages/server/src/connectors/antigravity/{manifests,plugins,skills,antigravity}.ts`
- `packages/server/src/connectors/grok/extensions.ts`
- `CLAUDE.md`

## Testing

`npm test` and `npm run typecheck`, with a planted secret in every new source
in `extensions-secrets.test.ts`. Then `verify` against sandboxed fixtures.

## Risks / open questions

- Not read, follow-up: plugins in `~/.grok/installed-plugins`, where
  `grok plugin install` puts them; `[plugins].paths` outside `~/.grok` or
  starting with `~`.
- Grok's project plugin rows, follow-up: a plugin in a repository's
  `.grok/plugins` is also off until enabled, a repository cannot turn on a
  plugin of the home directory, and rows show the directory name where a switch
  needs the manifest's.
- The skills and subagents of a plugin kept in a repository are counted on its
  row but not listed, for `.agents/plugins` as before and now for registered
  ones; follow-up.
