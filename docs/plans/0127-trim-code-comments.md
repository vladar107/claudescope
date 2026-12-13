# 0127. Trim redundant code comments

- **Status:** done
- **Date:** 2026-12-13
- **PR:** [#183](https://github.com/vladar107/claudescope/pull/183)

## Context

The contributor and agent guides encouraged matching the existing comment
density. Many comments repeated names, types, or test descriptions.

## Goal

Keep short explanations of non-obvious constraints without changing behavior.

## Decisions

Preserve tool directives, fixtures, and runtime strings. DuckDB hashes the
full schema text, so even a SQL comment change there forces a reindex.

## Approach

1. Remove redundant comments and shorten explanations of constraints.
2. Align both guides with the same rule.
3. Compare compiled output with the original and run the test suites.

## Files affected

- Application code, tests, and styles under `packages/`
- Build and development scripts, `flake.nix`, and the herdr plugin
- `CLAUDE.md` and `CONTRIBUTING.md`

## Testing

Compare JavaScript and CSS output with esbuild. Run `npm run typecheck`,
`npm run build`, `npm test`, ShellCheck, and `sh plugins/herdr/test/run.sh`.

## Risks

Comment markers also occur in transcript fixtures and template literals.
Compare parsed source before and after the edit to catch accidental changes.
