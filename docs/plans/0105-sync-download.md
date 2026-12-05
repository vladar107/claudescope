# 0105 — Sync download

- **Status:** done
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/150>

## Context

Card 5 of [plan 0102](./0102-cross-machine-sync.md) (Kaneo CLA-18). Card 3
landed the S3 client, the envelope, and the bucket format (`sync/s3.ts`,
`sync/envelope.ts`, `sync/format.ts`, `test/fake-s3.ts`). Card 1 (plan
[0103](./0103-sync-multi-root-indexing.md)) made the indexer read
`~/.claudescope/mirror/<machineId>/<agent>/<root>/` and `machine.json`, and
treats a present machine dir with no valid `machine.json` as failed (sessions
kept), an absent one as deleted. Card 4 (upload, CLA-17) runs in parallel and
writes what this card reads. Scheduling, settings, credentials, and the status
API are Card 6; this card is a library call that Card 6 schedules.

## Goal

`pullAll()` makes every other machine's mirror match its latest manifest,
writing only inside `MIRROR_DIR`, never leaving a partial file in a connector
root, and pruning nothing for a machine unless its whole pass succeeded.

## Decisions

- **One entry point, one report.** `pullAll({ client, keys, localMachineId,
  mirrorDir?, signal? })` returns a pass-level error (a failed list) or, per
  machine, `status: 'updated' | 'unchanged' | 'skipped' | 'absent'`, a skip
  reason (`no-manifest`, `manifest-fetch`, `decrypt`, `invalid`, `too-new`
  with its `minReaderVersion`, `rollback`, `segment-fetch`, `hash-mismatch`,
  `write`, `disk-space`, `aborted`), and counts (files written, bytes
  downloaded, files pruned, files ignored). `absent` is a mirrored machine
  no longer in the bucket. Card 6 persists the report as status. Concurrent
  calls in one process share the in-flight pass; only the daemon pulls.
- **Abort between calls.** `signal` is checked before every S3 call and
  every rename; each call is already bounded by the client's timeout.
  `sync/s3.ts` is not changed.
- **Machines.** Every common prefix under `v1/machines/` must be a lowercase
  UUID (`isMachineId`) before it touches a path; anything else is counted
  and reported. The local machine's prefix is skipped. The manifest's
  `machine.id` must equal its prefix.
- **Nothing is created before a valid manifest.** A 404 manifest (a first
  push still uploading segments), a decrypt error, an invalid or too-new
  manifest touch no directory, so a new machine never shows up to the
  indexer as a failed one.
- **State lives in the machine's mirror dir**, `mirror/<id>/.sync-state.json`:
  a state schema version, a reader fingerprint (the synced connectors and
  their root names), the manifest `seq` and ETag of the last fully applied
  pass, and per file its `sha256`, segment ids, and the `stat` taken after
  its rename. Inside the mirror dir, "Forget machine" and "Delete downloaded
  data" drop it with the files. The indexer reads only `machine.json` and
  connector dirs, and connector ids never start with `.`. An unparseable
  state, an unknown schema version, or a fingerprint change (a reader that
  learned a new agent) is treated differently: an unparseable state or an
  unknown schema version counts as absent; a fingerprint change drops only
  the ETag, so the manifest is fetched unconditionally while the per-file
  entries still spare unchanged files.
- **A 304 is checked, not trusted.** On `not-modified`, every stored file is
  `stat`ed; any mismatch drops the ETag and fetches the manifest
  unconditionally, then runs the normal path. A clean idle pass is one `GET`
  plus a `stat` per file.
- **A file is left alone** when the stored entry's `sha256` equals the new
  entry's and the mirror copy matches the stored `stat`. A file whose stored
  segments are a prefix of its new segments, and whose copy matches the
  stored `stat`, gets only its new segments appended. Anything else is
  fetched whole.
- **Staging outside every connector root.** A file is assembled in
  `mirror/<id>/.staging/` under a random name, hashed while written, checked
  against the manifest's `size` and `sha256`, `fsync`ed, given the source
  mtime, and renamed into place. A connector never sees a temp name. Staging
  is cleared at the start of each machine's pass. Directories are 0700 and
  files 0600 (`STATE_FILE_MODE`), staging and state included.
- **Verified files land as they complete; the commit point is the state.**
  After a valid manifest, `machine.json` is written (from its `{ id, name }`,
  atomically, when it changed), so a first pull spanning several passes is
  indexed as it lands instead of reading as a failed machine. Each verified
  file is then renamed into place and recorded in the state, flushed in
  batches (every 50 files or 5 s, serialised) and always on pass exit,
  failure and abort included; a crash costs at most one batch, which the
  "left alone" rule then re-checks. Only when every file succeeded, in this
  order: prune, deferred renames (each recorded), then `seq` and ETag last,
  so a crash anywhere before leaves no ETag and the next pass fetches the
  manifest. Manifest-level failures change nothing. This refines 0102's
  "its mirror stays as it is" (owner's call): verified files may land on a
  failed pass; nothing is pruned on one.
- **Type changes commit after the prune.** A file whose target path is an
  existing file used as a directory, or an existing directory, stays in
  staging until the prune step removes the old entry, then is renamed. A
  file-to-directory change between two manifests can't wedge a machine.
- **Segment 404 refetches the manifest once**, unconditionally. A changed
  manifest restarts that machine's pass; the same manifest or a second 404
  skips it. Each segment is opened with `segmentAad(machineId, id, index)`,
  `index` being its position in the file's segment list, and its `sha256`
  checked. Manifests and segments are fetched with explicit `maxBytes`
  (`MAX_MANIFEST_BYTES`; `MAX_SEGMENT_BYTES` plus `ENVELOPE_OVERHEAD`).
  Segments are fetched one at a time per file, up to 4 files at once.
- **Rollback is refused.** A manifest whose `seq` is below the stored one
  skips the machine with `rollback` (reporting both values), so a provider
  replaying an old manifest can't prune newer files. This relies on Card 4
  deriving `seq` from the bucket's current manifest, not from local state
  that a backup restore could roll back.
- **Paths are checked twice.** `parseManifest` rejects unsafe relative paths
  and collisions within one manifest. Before writing, `agent`/`root` must
  name a synced connector and one of its roots (else the file is ignored and
  counted: a newer writer), the target must resolve inside
  `mirror/<id>/<agent>/<root>/`, and every existing component from `mirror/`
  down must be a real directory, not a symlink.
- **Disk space.** Before a machine's pass, the bytes to fetch plus the
  largest staged file are compared with `statfs` free space less a margin;
  short of it, the machine is skipped with `disk-space`.
- **Prune scope.** After a successful pass, files under the known
  `<connectorId>/<rootName>` dirs that the manifest does not name are
  deleted, compared by the manifest's case- and NFC-insensitive key so a
  case-only rename on APFS never deletes the file just written. Empty dirs
  below the root are removed; the root dir, `.staging`, the state file, and
  dirs of unknown agents are left alone.
- **Machines that vanished from the bucket are kept** and reported `absent`;
  removing them is Card 6's "Forget machine".
- **`sync/format.ts` and `sync/s3.ts` are not changed.**

## Approach

One Opus worker does Chunk A in sequence, `mirror-fs.ts` first.

### Chunk A — `sync/mirror-fs.ts`, `sync/download.ts`, tests (wave 1)

`mirror-fs.ts`: safe target resolution, stage/verify/rename, prune, state
read and write; tested without S3. `download.ts`: list, manifest, segments,
refetch, report; tested against `test/fake-s3.ts` with a test-side writer
that seals manifests and segments through `format.ts`/`envelope.ts`.

- Tier: complex (Jev 0.98). Depends on: nothing.
- Acceptance (each a test):
  - a second pull is one 304 and fetches nothing; after an unrelated
    manifest change, untouched files fetch zero segments;
  - an appended file fetches only its new segment;
  - a file dropped from the manifest is pruned; a case-only rename is not;
  - a file that becomes a directory (and the reverse) converges in one pass;
  - one failed segment of several: verified files stay, nothing is pruned, a
    dropped file is still present, the next pass fetches only what's left;
  - a stalled GET (`stallNext`) leaves no partial file in any connector dir;
    a pre-seeded crash state (junk in `.staging`, old state, some files
    already new, a prune half done) converges with no stray file and no
    wrong prune;
  - a failed list prunes nothing; a wrong key gives `decrypt` and prunes
    nothing; a too-new manifest gives `too-new` and writes nothing; a lower
    `seq` gives `rollback`;
  - a 404 manifest or a decrypt error on a new machine creates no directory;
  - a segment 404 with a newer manifest succeeds after one refetch; a second
    404 skips; a wrong `sha256` gives `hash-mismatch` and no rename; machine
    A's manifest under B's prefix and swapped segments are rejected;
  - a `../` or absolute path, a malformed or uppercase machine prefix, and a
    symlinked dir under `mirror/` are rejected; a walk of the temp root finds
    nothing outside `mirror/`, and every mirror dir is 0700 and file 0600;
  - a corrupt state file gives a full pass; a changed fingerprint refetches
    the manifest and fetches zero segments for unchanged files; a deleted
    mirror file is restored despite a 304;
  - an unknown agent's file is counted, not written, not a failure; the
    local machine's prefix is never pulled.

### Chunk B — live R2 check (wave 1)

`test/sync-r2.live.test.ts`: when `CLAUDESCOPE_R2_LIVE=1` is set and
`~/.config/claudescope-r2-test.env` exists (opt-in, so a plain `npm test`
stays offline), put two objects under a random prefix in the test bucket, list them
with and without a delimiter (paged with `maxKeys: 1`), get one, and delete
both; skipped otherwise.

- Tier: simple (Jev 1.00). Depends on: nothing.
- Acceptance: passes with the env var and the credentials file, reports
  skipped otherwise; never runs in CI.

### Chunk C — docs (orchestrator, after A)

This plan to `done` with the PR link, its index row, and a CLAUDE.md gotcha
for the rules a later change could break: staging outside connector roots,
nothing created before a valid manifest, prune and ETag only after a full
pass.

## Files affected

- `packages/server/src/sync/mirror-fs.ts`, `sync/download.ts` (new)
- `packages/server/test/sync-mirror-fs.test.ts`,
  `test/sync-download.test.ts`, `test/sync-r2.live.test.ts` (new)
- `docs/plans/0105-sync-download.md`, `docs/plans/README.md`, `CLAUDE.md`

## Testing

`npm test` and `npm run typecheck`; the live R2 test run locally with
credentials.

## Risks / open questions

- Card 4 is written in parallel: the segment AAD index, segment order, and
  a `seq` that only grows (previous manifest's plus one) are the contract
  between the two cards, confirmed by the CLA-17 session: `seq` is the
  bucket's current manifest's plus one, and a push that changes nothing
  writes no manifest. A `seq` that goes backwards leaves "Forget machine"
  as the only recovery.
  A round-trip test (upload then download) belongs to Card 6.
- Multi-file sessions (Grok's three files, Claude Code subagent metadata)
  are consistent only eventually: the indexer may read a session between two
  of its renames, and the next pass corrects it.
- A second process pulling at the same time would clear the first one's
  staging and make it fail with `write`. That is safe, and only the daemon
  pulls.
