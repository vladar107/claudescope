# 0112 — Sync: match projects across machines

- **Status:** done
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/161>

## Context

Follow-up card of [0102](./0102-cross-machine-sync.md) (Kaneo CLA-21). A
remote session groups by its own `project_cwd`, so a repo cloned at
`/home/alice/src/foo` on one machine and `/Users/alice/src/foo` on another
shows as two projects. The manifest already carries `machine.home`; download
does not keep it yet.

## Goal

A remote project whose path under its machine's home dir equals a local
project's path under the local home dir merges into that local project. The
user can map a remote project onto any local project by hand, or keep an
automatic match apart.

## Decisions

- **Match by path relative to home only; no git remotes.** The owner sees git
  remote URLs as a needless disclosure, so the manifest stops carrying them
  (`projects[].gitRemote` is removed from the format; the Sync 4 agent drops
  the reader). A bare last-segment name match was rejected: `app` or `api`
  would merge unrelated repos.
- **Remote → local only.** A project with no local copy stays one project per
  remote cwd (two machines with the same cwd already merge today).
- **Rewrite `sessions.project_cwd`, nothing else.** Projects, analytics,
  search, digest, and memory all group on that column, so they follow with no
  route changes. `sessions.cwd` (where a session started) stays raw.
  `files.project_cwd` stays raw. No schema change, so no forced rebuild.
- **Precedence:** a manual rule, then the home-path match. A manual rule maps
  `(machineId, remoteCwd)` to a local project cwd, or to `null` ("keep
  separate"). A rule whose target is no longer a local project is inert and
  kept.
- **Rules live in `~/.claudescope/project-map.json`**, owner-only, written
  atomically; a corrupt file reads as no rules and is never overwritten
  silently (same handling as `settings.json`).
- **Last-known homes and the link snapshot persist in the `meta` table** as
  JSON values (`remote_homes`, `project_links`), written only when they
  change. No new table or column, so no schema bump and no forced rebuild.
  A machine whose `machine.json` fails to read keeps its last-known home, so
  its projects never un-merge (and their ids never change) on a transient
  failure. The snapshot is seeded at boot like the machines map, so the API
  still has every remote project's raw cwd after a restart and an idle pass.
- **Changing a rule regroups through the indexer, never beside it.** An
  exported `requestRelink()` in `data/index.ts` marks derived tables dirty and
  resolves once a pass that started after the mark has finished; the PUT and
  DELETE routes await it and answer with the resulting project id.
- **A project's id changes when it links or unlinks** (the id hashes the
  cwd), so the API returns the new id and the web navigates to it.
- **Rules are per source.** The key is `(machineId, remoteCwd)`; the picker on
  a remote-only project seen on several machines writes one rule per source.

## Approach

1. **Home in the mirror.** Download writes `home` into `machine.json`;
   `readMirrorMachine` parses it (absolute path, capped length, control
   characters rejected); `KnownMachine` gains `home?`.
2. **Project links** (`data/project-links.ts`): rule store; a pure resolver
   (inputs: local home, local project cwds, remote `(machineId, home,
   projectCwd)` pairs, rules); `applyProjectLinks(conn, localId)` called at
   the end of `rebuildSessions`. It reads local project cwds from
   local-machine sessions and remote `(machine_id, project_cwd)` pairs before
   any change, resolves, then applies one `UPDATE … FROM` a staged table built
   with escaped values, and stores the snapshot. Path rules: the remote cwd
   must equal the home or start with home + the separator detected from that
   home (`/home/alicex` never matches `/home/alice`); a root home (`/`, `C:\`)
   never matches; the remainder is split on `/` and `\` and joined onto the
   local home with the local separator, with no `..` normalisation and no
   filesystem access; it matches only if that exact cwd is a local project.
   Between the INSERT and the UPDATE a route can briefly see raw remote cwds,
   like the existing window during the rebuild.
3. **API.** `ProjectMeta.sources?: { machineId, machineName, cwd, isLocal,
   link?: 'manual' | 'home-path' }[]`, present when more than one machine is
   known. `PUT /api/project-links` `{ machineId, remoteCwd, localCwd: string |
   null }` saves a rule; `DELETE /api/project-links` `{ machineId, remoteCwd }`
   (query parameters) clears it back to automatic. Validation: `machineId` a
   known machine other than the local one; `remoteCwd` a remote project in the
   current snapshot; `localCwd` a current local project or `null`; string
   length and rule count capped; a corrupt `project-map.json` makes a write
   fail with an error instead of overwriting it. Both await `requestRelink()`
   and return `{ projectId }`.
4. **Web.** Project page header: a project with no local source gets a "Same
   project as…" select of local projects (plus "Automatic" when a rule
   exists); a project with linked remote sources lists them with an
   **Unlink** button (writes a keep-separate rule). After a save it navigates
   to the returned project id. Hidden with one machine.
5. **Drop `gitRemote`** from `Manifest` and its parser/test, and from plan
   0102 (decision, Card 4, follow-up). A manifest still carrying the field
   parses; the field is ignored. A separate commit in this PR; the Sync 4
   agent removes its git-remote reader in its own branch.

## Files affected

- `packages/server/src/sync/mirror-fs.ts`, `sync/download.ts`, `machine.ts`,
  `data/index.ts` — home plumbing; `rebuildSessions` calls the linker;
  `requestRelink()`; boot seeding of the snapshot.
- `packages/server/src/data/project-links.ts` (new) — store, resolver, apply.
- `packages/server/src/routes/projects.ts`, `routes/project-links.ts` (new),
  `routes/index.ts` — sources and rule routes.
- `packages/shared/src/api.ts` — `ProjectSource`, link request types.
- `packages/web/src/api/client.ts`, `pages/browse/ProjectLayout.tsx`, CSS.
- `packages/server/src/sync/format.ts`, `test/sync-format.test.ts`,
  `docs/plans/0102-cross-machine-sync.md` — drop `gitRemote`.
- `CLAUDE.md` — one gotcha line (remote `project_cwd` is rewritten; the raw
  cwd is not in `sessions`).

## Testing

- Unit: resolver edge cases — prefix lookalike, home itself, Windows home onto
  a POSIX local home, trailing separators, manual over automatic, inert
  manual rule, keep-separate rule.
- Integration (mirror fixtures, real DuckDB in a temp dir): a remote session
  under `<home>/src/foo` lands in the local `<homedir()>/src/foo` project, and
  its cost counts in that project's analytics, also with a `machine` filter;
  PUT/DELETE through the API regroup with zero file changes and return the
  new project id; each invalid PUT gets a 400; a corrupt `project-map.json`
  changes nothing and refuses writes; after a restart and an idle pass
  `sources` still lists the remote project; an unreadable `machine.json`
  keeps the merge; no `sources` with one machine.
- Each fix reverted once to see its test fail.
- Download test: `machine.json` carries `home`.
- `npm test`, `npm run typecheck`, web build, Playwright screenshots of both
  header states with two machines and none with one.

## Risks / open questions

- Case-insensitive filesystems: `~/Src/foo` vs `~/src/foo` does not match
  automatically; the manual mapping covers it.
- A mirror pulled before this change has no `home` in its `machine.json`
  until that machine pushes a new manifest (a 304 does not rewrite the
  file), so its projects match only after that push. Sync is unreleased, so
  only dev mirrors have this.
