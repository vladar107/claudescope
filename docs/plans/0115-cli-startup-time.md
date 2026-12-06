# 0115 — CLI startup time for the herdr plugin and Raycast

- **Status:** done
- **Date:** 2026-12-06
- **PR:** <https://github.com/vladar107/claudescope/pull/168>

## Context

Kaneo CLA-23. The herdr plugin and the Raycast extension call the
`claudescope` CLI for every query, and each call starts Node. A herdr popup makes
three or four calls (`live` and `resolve` in parallel, then `sessions`, then one
per fzf preview), so the CLI's startup cost shows up in every popup.

Measured on macOS (Node 24, claudescope 0.29.0, median of 20 runs):

| Call | Time |
| --- | --- |
| `node -e 0` | 40 ms |
| `claudescope version` | 129 ms |
| `claudescope resolve --json` | 191 ms |
| `claudescope live --json` | 193 ms |
| `npm config get prefix` | 190 ms |

A CPU profile of `version` showed where the time goes:
- About 21 ms goes to compiling the 946 KB `cli.js`.
- About 15 ms goes to `dlopen` of the DuckDB native addon, plus its JS.
- The rest goes to evaluating modules no query uses.

`cli.ts` imports `connectors/registry` (→ the claude-code connector →
`db/duckdb` → `@duckdb/node-api`) only for the `start` banner. It imports
`agent/mcp` (MCP SDK + zod, about half the bundle) only for `claudescope mcp`,
and `data/pricing-refresh` only for `pricing update`.

In the plugin, `csh_find_cli` falls back to a search when `claudescope` is not
on herdr's PATH. That search runs `npm config get prefix` (another Node start)
before it tries any candidate.

## Goal

A query command loads only what it uses: `version` in about 55 ms and
`resolve`/`live` in about 115 ms. The herdr plugin never starts Node to find
the CLI after a normal install.

## Decisions

- **Lazy imports alone are not enough; the bundle is code-split.** In a
  single-file ESM bundle, esbuild moves an external import (`@duckdb/node-api`)
  to the top of the file even when only a lazily-initialized module uses it, so
  the addon still loads. Dynamic imports alone measured 115 ms for `version`.
  With `splitting: true` the DuckDB import moves into the chunk that uses it,
  and `cli.js` drops to about 18 KB: 55 ms for `version`, 116 ms for `resolve`.
  Rejected: Node's compile cache, which saved about 20 ms and needs a wrapper
  entry plus a cache location.
- **Chunks sit beside `cli.js`/`server.js` in the package root** (esbuild's
  default chunk names, no subfolder). `config.ts`, `daemon.ts`
  (`SERVER_ENTRY`) and `install-method.ts` resolve paths from their own
  `import.meta.url`, and they can now land in a shared chunk, so a chunk must
  sit in the same folder as the entries. The published `files` list becomes
  `*.js`. The Nix flake copies all of `dist/`, and Homebrew installs the npm
  tarball, so neither changes.
- **The plugin records the CLI path at install.** The `[[build]]` step already
  runs once per `herdr plugin install`/`update`, in the user's shell
  environment, where `claudescope` is normally on PATH. A new
  `bin/build.sh` records the CLI path in the derived plugin state dir
  (`cli-path`), then runs the existing `install-keys.sh --build`. At runtime
  the lookup order becomes `.env` `CLAUDESCOPE_BIN` → PATH → fnm default alias
  → the recorded path → npm prefix → the rest of the search. The record is
  read from `HERDR_PLUGIN_STATE_DIR` and from the derived dir, in case the two
  differ. It is used only when it is an absolute path to an executable file,
  so a relative entry can't resolve against a pane's cwd. It sits after fnm's
  default alias because a record can name one Node version's install, and a
  stale older CLI would fight the daemon over versions. A path found in fnm's
  per-shell `fnm_multishells` link (removed when that shell exits) is recorded
  through the link's target, usually the default alias. The build's search
  skips the old record, so an update replaces a stale one, and a build that
  finds no CLI deletes it. The manifest version goes to 0.2.0. Rejected: writing the record at runtime, because
  the user wanted this as part of installation, and a runtime write would also
  be a second writer of the same file.
- **The search calls `npm config get prefix` only when it reaches that
  candidate.** Today it runs before the fnm candidates are tried, even when one
  of them matches. The search order is unchanged.

## Approach

1. `cli.ts`: dynamic `import()` for `connectors/registry`, `agent/mcp`,
   `data/pricing-refresh`. `sourcesLine()` becomes async.
2. `scripts/bundle.mjs`: `splitting: true`, and the generated `files` list
   becomes `*.js`. A metafile check fails the bundle when `cli.js` statically
   reaches DuckDB or the MCP SDK, so a stray static import can't silently undo
   the gain. It also fails when `cli.ts` moves into a shared chunk, where its
   `isEntrypoint()` check would never match. `CLAUDE.md` records the rule.
3. Plugin: add `bin/build.sh` and a `csh_record_cli` helper in `lib.sh`. Insert
   the recorded path into `csh_find_cli` and make the npm prefix lazy. Point the
   manifest's `[[build]]` at `build.sh`. Update the README's "Finding the CLI".
4. Tests in `plugins/herdr/test/run.sh`: the build records the path (also
   through an fnm per-shell link), replaces a stale record, and deletes it when
   no CLI is found; the runtime uses it from either state dir without running
   `npm`; fnm's default alias wins over it; a stale or relative record falls
   back to the search; a wrong `CLAUDESCOPE_BIN` still fails rather than using
   the record.

## Files affected

- `packages/server/src/cli.ts` — lazy imports.
- `scripts/bundle.mjs` — code splitting; `files` list; static-closure check.
- `CLAUDE.md` — the bundle description and the light-CLI rule.
- `plugins/herdr/bin/build.sh` (new), `bin/lib.sh`, `herdr-plugin.toml`,
  `README.md`, `test/run.sh`.
- `docs/plans/0115-cli-startup-time.md`, `docs/plans/README.md`.

## Testing

- `npm test`, `npm run typecheck`, `sh plugins/herdr/test/run.sh`.
- `npm run bundle`, then `npm pack ./dist` and an install into a temp prefix:
  `version`, `status`, `resolve --json`, `live --json`, `mcp` (initialize over
  stdio), `pricing update --help`, and `start`/`stop` against a sandboxed
  `CLAUDESCOPE_HOME` on a non-default port. This checks that every chunk ships
  and that `SERVER_ENTRY` and the web dir still resolve.
- Re-time the calls from Context against the packed install.

## Risks / open questions

- A future module that resolves files from `import.meta.url` must keep
  assuming the package root. Chunks in a subfolder would break it.
- A user whose recorded CLI later moves keeps the old path until it stops being
  executable or the next `herdr plugin update`. PATH, `.env` and fnm's default
  alias still take precedence, so the record only replaces the slow search.
- `install-keys.sh` keeps its own copy of the derived state-dir path; the
  record reader also tries `HERDR_PLUGIN_STATE_DIR`, so a drift between them
  costs only the shortcut.
