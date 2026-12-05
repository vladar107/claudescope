# 0104 — Sync: upload

- **Status:** done
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/155>

## Context

Card 4 of [0102](./0102-cross-machine-sync.md), Kaneo CLA-17. Card 3 landed
the S3 client, the encryption envelope, and the bucket and manifest format.
Card 1 landed machine identity, `files.machine_id`, and the connectors'
`sync` hook, which names companions and filters shared files. This card
writes what a machine uploads. Download is Card 5, CLA-18, built in parallel.
Settings, credentials, scheduling, status, and routes are Card 6.

## Goal

`pushOnce` uploads the transcripts of the opted-in projects recorded on this
machine as encrypted append-only segments and commits them with one sealed
manifest, so another machine can rebuild a native-shaped mirror from it. The
caller passes the S3 client, the derived keys, and the opted project cwds.

## Decisions

- **The manifest is sticky.** A push's manifest is the previous remote
  manifest's entries, carried as they are, plus fresh entries for the
  currently selected files. A project turned off keeps its last uploaded
  copy, and so does a transcript the agent deleted locally, as Claude Code's
  30-day cleanup does. 0102 says turning a project off only stops new
  uploads, and Card 5 prunes whatever leaves a manifest. Removing uploads is
  the purge follow-up. An advisor consult chose this over a manifest that
  lists only the current selection.
- **The remote manifest is the source of truth.** Each push fetches its own
  manifest, conditional on a cached ETag and plaintext copy in
  `~/.claudescope/sync/`, keyed by endpoint, bucket, and machine id. `seq` is
  the remote value + 1. The push aborts without writing or deleting on any
  read failure, on a manifest that does not decrypt or parse or needs a newer
  reader, and on a different install nonce, which means a cloned state dir.
  It also aborts on a 404 after this machine has pushed before: the bucket
  is wrong or the manifest was deleted, and treating it as empty would
  discard the history. A full copy of `~/.claudescope` carries the install
  nonce along with the machine id, so a push also refuses when the bucket's
  `seq` moved past the one this install last wrote, unless it is the `seq`
  this install saved as pending before its own manifest PUT.
  When the copy pushes first, the original install is the one refused.
- **Selection is local-only, by session root.** One query at push time
  attributes each local file of a synced connector through every
  `events.session_id` it holds to `sessions.project_cwd`. For a subagent file
  that id is the root session, so the file follows its parent. Each path must
  resolve, symlinks included, inside one of the connector's local roots and
  outside the state dir, where mirrors live. Companions and filtered shared
  files come from the connector's `sync` hook. Nothing is added to the index
  pass.
- **Turned-off sessions keep their shared-file lines frozen.** Antigravity's
  `history.jsonl` holds the text of every prompt, and Junie's `index.jsonl`
  holds task names, so filtering the current file by turned-off sessions would
  keep uploading their new prompts. A shared file's new content is the lines of
  turned-off sessions taken from the previously uploaded copy, followed by the
  lines of opted sessions taken from the current file. The previous copy comes
  from the push state, or from the bucket when the state lacks it; failing to
  read it aborts the push. When the filtered bytes are unchanged, the entry
  keeps its old mtime, so activity in projects that are not synced uploads
  nothing.
- **A transcript uploads only when every session in it is opted in.** A file
  holding rows of an opted session and of another project's session is
  skipped with a reason.
- **Per file: carry, append, or rewrite.** Same size and mtime: the entry is
  carried unread. When the file grew and the sha256 of the previously
  uploaded prefix still matches, only the tail is uploaded. The new segments'
  indexes continue the file's segment list, because each segment's AAD binds
  its index.
  Anything else, or a file past `ceil(size / 8 MiB) + 16` segments, is
  rewritten as fresh segments. A file is read once, up to the size stat'ed
  first, and skipped this push if it shrank or its mtime went backwards
  meanwhile.
- **Manifest last.** The manifest is built, size-checked, and parsed before
  the first segment PUT. Segments go up with `If-None-Match: *`, and a taken
  id gets a new id and a re-seal. The manifest goes up last. A push with no
  change writes no manifest. When a segment PUT fails, the files whose
  segments all landed are still committed and the error is rethrown, so a
  large first upload on a slow link makes progress across pushes. Pushes in
  one process run one after another, with at most one waiting, and a push can
  be cancelled before its manifest PUT.
- **Unreferenced segments go after a grace period.** A segment dropped by a
  commit is recorded in an owner-only local map; an orphan sweep lists this
  machine's own `seg/` prefix at most daily, or after an interrupted push. A
  segment is deleted only by a pass that verified the remote manifest's
  nonce, while it is still unreferenced, after it was seen unreferenced in two
  passes, and 24 h after it was first seen so. Losing the local map only
  delays deletion. An advisor consult chose the local map, seeded from the
  commit diff, over list timestamps or retired ids in the manifest.
- **No git remotes.** The manifest's projects list carries only each
  project's cwd. The owner ruled remote URLs a needless disclosure, so
  cross-machine project matching (CLA-21) uses the path relative to
  `machine.home`.
- **`sync/format.ts`, `s3.ts`, and `test/fake-s3.ts` are unchanged**; they are
  shared with Card 5.

## Approach

1. `sync/upload-plan.ts` — pure rules: carry/append/rewrite, segment ranges,
   compaction, path-collision drop, the segment GC state machine.
2. `sync/upload.ts` and `sync/upload-state.ts` — `pushOnce`: fetch and verify
   the manifest, select, diff, upload, commit, collect; owner-only local
   state.
3. Tests against the in-process fake S3 and a real index built from synthetic
   fixtures for every synced connector; an opt-in live test against R2.

## Files affected

- `packages/server/src/sync/{upload-plan,upload,upload-select,upload-state}.ts` — new.
- `packages/server/test/sync-upload-plan.test.ts`, `sync-upload.integration.test.ts`,
  `sync-upload-matrix.integration.test.ts`,
  `sync-upload-roundtrip.integration.test.ts`, `sync-upload-fixture.ts`,
  `sync-bucket-reader.ts`, `sync-upload-r2.live.test.ts` — new.

## Testing

`npm test` and `npm run typecheck`. Against the fake S3 server:

- A project never opted in leaves no trace in any decrypted object, shared
  files included, for every synced connector.
- A turned-off project stays listed, and a prompt added after the turn-off
  never reaches the bucket.
- A transcript mixing an opted and another project's session is skipped.
- A mirror file, or a symlink leaving its root, is never uploaded.
- An append uploads only the tail, across segment boundaries, and the file
  reassembles byte-exact; a truncated file is rewritten; compaction starts
  fresh ids at index 0.
- A push killed before the manifest leaves the previous manifest and its
  segments valid; a failed segment PUT still commits the finished files.
- A cloned state dir, a copied state dir, a 404 after history, other keys,
  and an unreadable manifest write and delete nothing.
- Segments are deleted only after the grace period and two sightings, and
  never another machine's.
- A mirror rebuilt from the bucket through Card 5's `pullAll` indexes the
  opted sessions as the source does.
- No secret reaches logs, errors, the result, the push state, or the
  manifest.

The live test runs only with `CLAUDESCOPE_R2_LIVE=1` and
`~/.config/claudescope-r2-test.env`.

## Risks / open questions

- The manifest only grows until the purge follow-up; a push past the
  manifest size limit fails before uploading anything and reports it.
- A growing transcript's uploaded prefix is read and hashed again on every
  push, so an active 200 MB transcript costs a 200 MB read per push.
- Compaction rewrites the whole file, so a large transcript that grows in
  small appends is uploaded again in full about every 17 pushes. Merging only
  the small trailing segments would avoid that; it is left for when the
  upload volume shows it matters.
- Pushes are serialised per process and the push state has no file lock. If
  the CLI and the daemon both pushed, one could save stale state and the next
  push would refuse as a copied state dir. Card 6 should push from the daemon
  only.
