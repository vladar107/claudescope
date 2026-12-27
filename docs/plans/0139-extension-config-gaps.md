# 0139 — opencode V2 agents, Grok's Claude servers, Antigravity manifests

- **Status:** done
- **Date:** 2026-12-27
- **PR:** [#211](https://github.com/vladar107/claudescope/pull/211)

## Context

[0135](./0135-home-extension-sources.md) left three home-directory sources
unread. Each one was checked against the vendor docs and by running the
installed CLI in a throwaway home: `opencode agent list` and `debug config`
(1.19.6), `grok inspect --json` (1.0.116) and `agy agents` (1.6.4).

## Goal

The Extensions page lists opencode subagents from the V2 `agents` key, the
servers Grok loads from `~/.claude.json`, and the plugins and skills that
Antigravity's `plugins.json` and `skills.json` register.

## Decisions

- **opencode: a V2 entry replaces the V1 entry of the same name** in one file,
  as in opencode's V2 source and as this connector already treats `mcp`.
  1.19.6 keeps the V1 entry instead; the two differ only for a name under both
  keys. An entry without a `mode` stays listed: 1.19.6 loads it as `all`,
  though V2 will read it as `primary`.
- **opencode: a model object is shown as `provider/model#variant`**, the V2
  string form of the same thing.
- **Grok: only the top-level `mcpServers` of `~/.claude.json`** is read, since
  the file also holds OAuth data. Grok itself also loads
  `projects.<cwd>.mcpServers`; those stay out. `[compat.claude] mcps = false`
  is honoured and a name in `config.toml` wins, both as Grok does.
  A name in `disabled_mcp_servers`, where `grok mcp disable` records these
  servers, shows as disabled.
- **Grok: no `~/.grok`, no read** — otherwise Claude Code's servers alone would
  make Grok appear as an installed agent.
- **Grok: the file is the one beside `~/.grok`** — Grok ignores
  `CLAUDE_CONFIG_DIR`.
- **Antigravity: one reader for both manifests**, which share a schema. `agy`
  1.6.4 shows these rules: relative `entries` start at `~/.gemini/config`,
  relative `inherits` are ignored, a manifest is read once, an entry is one
  item or a folder scanned one level deep, `exclude` beats `include_only`, a
  top-level `exclude` (inherited ones too) also hides what the default folders
  hold, and a registered item loses to one of its name in the default folder.
  `config.json` switches a registered plugin off by folder name like any other.
  `/skills` in a signed-in `agy` lists the same skills as this reader for a
  `skills.json` that uses each of these rules; `exclude` matches the directory
  name, not the frontmatter name, and covers `config/skills` and
  `~/.agents/skills`. That it spares the desktop folder is from the docs.
- **An excluded plugin keeps its row, marked disabled**, as a plugin that is
  switched off does since 0135. An excluded skill has no such state and gets
  no row.
- **An Antigravity plugin's skill is named `plugin:skill`** — `agy` loads a
  skill by reading its file, and a read from a `plugins/` folder is indexed
  under that name. With the bare name, which `agy` itself shows, such a load
  counted for nothing and the skill read as never used.
  A bare name recorded for a standalone skill stays that skill's: the fold of
  directory names onto skill names now skips a name another skill owns.
- **A registered skill can have unknown usage** — a load is recognised only
  under a `skills/` folder, and these may live anywhere. Such a skill carries
  `usageUnknown`: it shows "n/a", and neither the "never used" count nor the
  unused-skill insight includes it. Rejected: a wider path pattern, which
  would change what every agent's index counts.
- **Home manifests only** — `.agents/plugins.json` and `.agents/skills.json` in
  a repository need the confinement rules of in-repo config; follow-up.

## Approach

1. `opencodeSubagents` and `opencodeProjectSubagents` read both keys.
2. `grokMcpServers` adds the Claude servers.
3. `antigravity/manifests.ts` reads each manifest once, regular files up to
   1 MB only, and resolves it to item directories and an exclusion test; the
   plugin and skill readers use it.

## Files affected

- `packages/server/src/connectors/opencode/subagents.ts`
- `packages/server/src/connectors/grok/extensions.ts`
- `packages/server/src/connectors/antigravity/{manifests,plugins,skills,antigravity}.ts`
- `packages/server/src/connectors/{skill-names,types}.ts`,
  `packages/server/src/data/extensions/{inventory,skills}.ts`,
  `packages/server/src/data/insights/unused-extensions.ts`,
  `packages/shared/src/api/extensions.ts`,
  `packages/web/src/pages/extensions/tables.tsx` — `usageUnknown`.

## Testing

`npm test` and `npm run typecheck`, with a planted secret in every new source
in `extensions-secrets.test.ts`. Then `verify` against sandboxed fixtures.

## Risks / open questions

- Grok also loads `~/.cursor/mcp.json`; not read, follow-up.
- V2 markdown agents accept `disabled` and a `model` object. 1.19.6 ignores
  the first and rejects the second, so files are read as before.
