# 0179 — Codex: full paths for relative patches

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#291](https://github.com/vladar107/claudescope/pull/291)

## Context

A Codex patch can name a file by a relative path, and the connector kept it. Codex's own
`FileChange` records have the full path. Files changed groups edits by the path as text, so one file
showed as two entries, each with a part of the edits.

## Goal

A file that Codex edited is listed once, whatever form of its path the patch used.

## Decisions

- **The connector resolves the path, not `buildChangeset`** — only the connector knows the folder,
  and the indexed file edits need the same path.
- **The folder is `turn_context.cwd` of the turn with the call** — Codex applies a patch in that
  folder. `session_meta.cwd` is only where the session started, and counts until the first turn. A
  fork copies a tool call only together with its `turn_context`, so the copy gets the same path.
- **The form of the path decides between Windows and POSIX rules, not the system** — a synced
  Windows session can be read on a Mac.
- **A patch that names an environment keeps its paths** — the folder of that environment is not
  recorded, and a wrong full path is worse than a relative one.
- **`indexRevision` 5** — Codex rollouts are read again once.

## Approach

1. `patchedFiles` in `codex/file-changes.ts` parses a patch and resolves its paths.
2. `parseRollout` uses it for a direct `apply_patch` and for a script that only applies one patch.

## Testing

Integration tests: one file edited both ways, a patch after the folder changed, a Windows path, and
a fork whose copied call gives the path of the original.

## Risks / open questions

- The output of an edit now names the full path too, as it does for recorded edits.
