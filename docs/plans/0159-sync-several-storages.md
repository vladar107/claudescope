# 0159 — Sync with several storages, one per project

- **Status:** done
- **Date:** 2026-12-30
- **PR:** https://github.com/vladar107/claudescope/pull/252

## Context

Kaneo CLA-95. Sync knows one S3-compatible bucket. Private projects should go to
a bucket on the home NAS and never reach the work Mac or an external provider,
while other projects go through a public bucket. One machine therefore needs
several storages at once, and each project needs a choice between them.

## Goal

The Sync tab lists storages. Each project on this machine uploads to one storage
or to none. Downloads of all storages appear in one Claudescope, and a session
counts once.

## Decisions

- **The current setup is the storage `default`, read from where it is today.** Its
  connection stays in `settings.json` and the `CLAUDESCOPE_SYNC_*` variables, its
  secret, projects, upload state and mirror stay in place. Nothing is migrated, so
  nothing can be uploaded twice, and an older version still works after a
  downgrade. More storages live in `sync/storages.json`.
- **A mirror per storage.** `default` keeps `mirror/`, the others get
  `mirrors/<storage>/`. A prune then only sees the files of its own manifest.
  Rejected: one mirror and a prune that knows all manifests, because a storage
  that is out of reach would have to block the deletes of the others.
- **Copies in two storages are resolved per file, before indexing.** Both copies
  have the same machine, root and relative path. The one with the newer
  modification time counts, then the longer one, then a fixed order. The choice
  depends only on what is on disk, so the index equals a rebuild. Rejected: the
  session shadowing that works between machines, because its fixed order would
  show an old copy for as long as the old storage is out of reach.
- **A move is derived, not recorded.** A project is moving while a storage's
  manifest names it and it is assigned to another one. A crash cannot lose that.
  1. The new storage gets the project with its normal push. Sessions that this
     machine no longer has on disk are copied from the old storage.
  2. The old storage drops a file only when a manifest that was read from the new
     storage in this process holds the file at least as new.
  3. The dropped objects are deleted at once, without the usual day of grace.
     A reader that misses a segment already reads the manifest again.
- **Files whose project is unknown stay where they are and are reported.** The
  project of each uploaded file is recorded from now on. A file from before that
  has none when this machine no longer holds it.
- **Switching a project to none keeps its uploads until a purge**, as today.
- **A certificate file per storage.** Node's `fetch` takes no certificate, the
  system's certificates need Node 22.15, and `NODE_EXTRA_CA_CERTS` works only when
  the process starts. A storage with a certificate file uses `node:https` with the
  bundled roots and that file. The check is never switched off.
- **Two storages cannot name the same bucket**, because they would share one
  manifest.
- **Download is off for a new storage**, as today.
- **Status, locks and running tasks are per storage.** The intervals and the
  compression stay common.

## Approach

1. Storages in the settings and the state, a mirror per storage, the choice
   between copies in the indexer.
2. Push, pull, purge and status per storage, and a storage per project.
3. Moving a project between storages.
4. The Sync tab and the docs.

## Files affected

- `packages/server/src/sync/`: `storages.ts`, `ca-fetch.ts`, `upload-pass.ts` and
  `upload-move.ts` are new; `config.ts`, `scheduler.ts`, `status.ts`, `setup.ts`,
  `upload.ts`, `upload-select.ts`, `upload-state.ts` and `download.ts` change.
- `packages/server/src/data/indexing/{mirror-scan,index}.ts`: all mirrors, and the
  choice between copies.
- `packages/server/src/routes/sync.ts`, `packages/shared/src/api/sync.ts`.
- `packages/web/src/pages/settings/`: the Sync tab.
- `docs/sync.md`, `docs/configuration.md`, `SECURITY.md`.

## Testing

`npm test`, `npm run typecheck`. Against fake S3 servers: one machine uploads to
two storages and another downloads both; a machine with only the public storage
finds nothing of a private project; one storage out of reach; an existing setup is
carried over without an upload; a move that stops at each step.

## Risks / open questions

- After a downgrade, the projects of the other storages do not upload, and saving
  the project list there drops their assignment.
- The final check against the bucket on the NAS needs NAS-11.
