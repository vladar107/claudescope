# 0156. Shrink the agent guide

- **Status:** done
- **Date:** 2026-12-30
- **PR:** [#243](https://github.com/vladar107/claudescope/pull/243)

## Context

`CLAUDE.md` had 725 lines (52 KB), and an agent reads all of it in every session.
Two thirds were notes on single features. Many repeated a code comment, a test or
a page in `docs/`.

## Goal

A guide that holds only the rules an agent would otherwise break.

## Decisions

- **A rule stays when breaking it causes a bug that is hard to see.** What the
  code, a comment, a test or `docs/` already says is removed.
- **Format facts move to `packages/server/src/connectors/CLAUDE.md`.** The code
  does not record most of them, so they are kept. Claude Code loads that file when
  it reads a file in the directory. Other agents may not, so the root guide links
  to it.
- **History is not kept in the guide.** The plans and git hold it.

## Files affected

- `CLAUDE.md`: rewritten.
- `packages/server/src/connectors/CLAUDE.md`: new, with an `AGENTS.md` link.
- `CONTRIBUTING.md`, `docs/architecture.md`, `.github/pull_request_template.md`:
  point to where the content is now.

## Testing

markdownlint, a check of relative links, and a check that every identifier the
two guides name exists in the repository.

## Risks

A removed note may turn out to be needed. The old text is in
`git show a11266e:CLAUDE.md`.
