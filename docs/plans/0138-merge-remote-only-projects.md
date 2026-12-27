# 0138 — Sync: merge projects that exist only on other machines

- **Status:** done
- **Date:** 2026-12-27
- **PR:** <https://github.com/vladar107/claudescope/pull/209>

## Context

[0112](./0112-sync-project-matching.md) merges a remote project only into a
project with a local session ("Remote → local only"). On a machine that mostly
downloads, `/Users/alice/src/app` and `/Users/a.smith/src/app` from two other
machines stay two projects until someone starts a session in `~/src/app` there.
The manual mapping does not help, because it offers local projects only.

## Goal

Remote projects of two or more machines at the same path under their home dirs
are one project, with or without a local session.

## Decisions

- **The merged project takes the path under the local home.** Its id then stays
  the same when a local session appears later. The path may not exist on this
  machine. Picking one remote's path was rejected: the id would depend on which
  machine wins.
- **Merge only when both the machines and the raw paths differ.** A project of
  one machine keeps its own path. Machines that share one raw path already
  group, so their project id does not change.
- **Rules keep their precedence.** A project with a manual link or a
  keep-separate rule does not count towards a merge. Unlinking one of two
  remotes gives both their own paths back.
- **The link inputs digest carries a resolver version**, so an existing index
  regroups on the first pass after the upgrade, with no transcript reloaded.
- **Manual links still target local projects only.**

## Approach

1. `resolveProjectLinks` first resolves each remote alone, then links the home
   matches that have a local project or a matching remote.
2. `linkInputsDigest` includes `LINK_RESOLVER_VERSION`.
3. The project header lists the linked remotes with **Unlink** also when the
   project has no local source.

## Files affected

- `packages/server/src/data/projects/links.ts` — resolver and digest.
- `packages/web/src/pages/browse/ProjectSources.tsx` — linked remotes in a
  remote-only project.
- `docs/sync.md`, `CLAUDE.md` — the new rule.

## Testing

- Resolver unit tests and mirror-fixture integration tests with two remote
  machines: merge, unlink and reset, a local session arriving later, and an
  index written with the old digest.
- `npm test`, `npm run typecheck`, and the project header in a browser.

## Risks / open questions

- The ids of the merged remote projects change once, so old bookmarks to them
  stop working.
