# 0113 — Sync: purge this machine's uploads

- **Status:** done
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/157>

## Context

Follow-up card of [0102](./0102-cross-machine-sync.md), Kaneo CLA-22. Someone
who opts a project in by accident needs a way to take back what was uploaded.
Turning the project off only stops new uploads, because the manifest is
sticky ([0104](./0104-sync-upload.md)). Segment names are random, so cleaning
up by hand in the bucket is impractical.

Upload (Card 4) is on `main`. Settings, routes, and scheduling (Card 6) and
the Sync tab (Card 7) are not, so this PR ships the server operation only.

## Goal

`purgeUploads({ client, keys, target })` deletes every object under this
machine's `v1/machines/<id>/` prefix and resets its local push state, so the
next push uploads from scratch.

## Decisions

- **Manifest first, segments after.** While the manifest exists, every
  segment it references does too. A reader therefore never sees a manifest
  whose segments are gone. Download already reads a missing manifest as "no
  manifest yet" and an empty prefix as `absent`, and neither prunes a mirror.
- **The push state is reset last.** The state is replaced only after a final
  list of the prefix comes back empty. Until then the state still holds the
  cached manifest, so a push after a purge that was cut short refuses with
  `ManifestMissingError` instead of uploading next to the remains. Running
  the purge again finishes the job.
- **`seq` continues across a purge.** A reader refuses a manifest whose
  `seq` is below the one it applied (`rollback`), so a push restarting at 1
  would stop every other machine from syncing this one. The reset state
  keeps `seqFloor`: the highest of the cached manifest's `seq`, the pending
  `seq`, and the remote manifest's `seq`, read before deleting so a lost
  state file still counts. The next manifest is `seqFloor + 1`. Readers then
  apply it as a normal update and prune the purged files from their mirrors.
  The rejected alternative was to make readers accept a restart, which
  changes download's never-prune-on-doubt rule.
- **Verify by listing.** Up to three list-and-delete rounds, then one more
  list that must be empty, or `PurgeIncompleteError`. The prefix belongs to
  this machine only, so anything left there is ours to delete.
- **Purge shares the push queue.** A purge runs after the push that is
  running for the same target. A push waiting behind that one is rejected
  with `PushCancelledError`, because its project list predates the purge. A
  push requested later runs after it, unless another purge is requested
  before it starts.
- **No project opt-out here.** A purge does not change which projects are
  opted in, so a later push uploads them again. The Card 6 route switches
  every project off before it calls `purgeUploads`.
- **Other machines' mirrors follow the next push.** Download keeps an
  `absent` machine's mirror by design, so the purged files stay on other
  machines until this machine pushes again. "Forget machine" (Card 6)
  removes them without a push.

## Approach

1. `sync/purge.ts`: `purgeMachinePrefix` lists the prefix, deletes the
   manifest, then deletes the rest 8 at a time, and repeats until a list
   comes back empty. The first failure stops new deletes and is rethrown.
2. `sync/upload-state.ts`: `seqFloor` in the push state.
3. `sync/upload.ts`: `purgeUploads` occupies the per-target queue that
   pushes use, cancels the waiting push, records `seqFloor`, and resets the
   state. A push numbers its manifest above `seqFloor`.

## Files affected

- `packages/server/src/sync/purge.ts` — new: the remote deletion.
- `packages/server/src/sync/upload.ts` — `purgeUploads`,
  `PushCancelledError`, the queue changes, and the `seq` floor.
- `packages/server/src/sync/upload-state.ts` — `seqFloor`.
- `packages/server/test/sync-purge.integration.test.ts` — new.

## Testing

Integration tests against the fake S3 server, with pushes built from a real
index:

- Only this machine's objects are removed and its push state is reset;
  `bucket.json` and another machine's objects stay.
- After a purge, with the state file deleted beforehand, the next push
  continues the `seq`, and a reader that had applied the old `seq` accepts it
  and drops the purged files from its mirror.
- When the manifest delete fails, no segment is deleted.
- A purge cut short keeps the push state, so the next push refuses. A second
  purge finishes, and the next push continues the `seq`.
- When objects keep reappearing, the purge fails with `PurgeIncompleteError`
  and keeps the push state.
- Against a running push, a waiting push, and a push requested during the
  purge, the purge runs after the running push, cancels the waiting one, and
  the later push runs after it.

Each of these tests failed with its guard reverted.

## Risks / open questions

- Follow-up card: the Card 6 route ("Purge my uploads": switch every project
  off, then purge) and the Sync tab button with a confirmation (Card 7).
- A purge cut short while the state file was already lost cannot refuse the
  next push: it uploads as a first push, and the remaining segments wait for
  the orphan sweep. The manifest is gone in that case, so readers never see
  them.
- A copied `~/.claudescope` shares the machine id, so a purge from the copy
  also deletes the original install's uploads. That is the same limitation
  0104 records for clones.
