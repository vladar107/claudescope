# 0125 — Sync: Purge my uploads route and Sync tab button

- **Status:** done
- **Date:** 2026-12-13
- **PR:** [#180](https://github.com/vladar107/claudescope/pull/180)

## Context

Follow-up of [0113](./0113-sync-purge-uploads.md), Kaneo CLA-34.
`purgeUploads` is on `main`, but nothing calls it, so a user cannot take
back what a project already uploaded. 0113 left the route ("switch every
project off, then purge") and the Sync tab button behind a confirmation for
this card.

Deleting `v1/machines/<id>/` by hand in the bucket console is not a
workaround: the local push state still records the manifest, so every later
push fails with `ManifestMissingError`. The docs must not suggest it.

## Goal

`POST /api/sync/uploads/purge` switches every project off and deletes
everything this machine uploaded. The Sync tab offers it as **Purge my
uploads** behind a confirmation dialog, and `docs/sync.md` gains a "Purge"
bullet under "Stop syncing".

## Decisions

- **Projects off first, then purge, in the scheduler.** `purgeNow()` in
  `sync/scheduler.ts` saves an empty project list and then calls
  `purgeUploads` with the scheduler's stop signal. Both steps happen in one
  synchronous stretch, so no push tick can snapshot the old list between
  them. A purge that fails leaves the projects off; running it again
  finishes the job (0113).
- **A push requested during a purge needs no guard of its own.** It
  snapshots no projects, and `pushOnce` queues it behind the purge. By the
  time it runs, the purge has reset the push state, so there is no previous
  manifest, and `differs()` refuses to write an empty first one. The bucket
  holds no manifest after a purge. A second purge request joins the running
  one; a purge requested after the scheduler stopped does nothing, and one
  a stop cuts short is not logged as a failure.
- **Projects can't change during a purge.** `PUT /api/sync/projects`
  answers 409 `purge-running` while it runs: a project switched on then
  would be uploaded again right after the purge answered 200.
- **The route waits for the result.** A background purge would need a new
  persisted status (running, last outcome, last error) for one rare action.
  The purge is bounded (three list-and-delete rounds, 8 deletes in flight),
  so the request answers when it is done: 200 with the fresh
  `SyncResponse` and `purged: { objectsDeleted, bytesDeleted }`.
- **Errors keep the fixed-code contract.** S3 and network failures answer
  502 `s3` with the mapped `syncError`. `PurgeIncompleteError` answers 409
  `purge-incomplete` ("run it again"). Anything else answers 500
  `purge-failed`, logged by code only like push and pull.
- **Status after a purge.** `lastPushError` is cleared, because a purge is
  the fix for `manifest-missing` after one that was cut short. The bucket
  size is recomputed (this machine's share is now 0). `lastPush` stays: it
  is history.
- **Other machines keep their copies.** 0113 decided that readers keep an
  `absent` machine's mirror. The docs say so and point to **Forget** on the
  other machines. No empty manifest is pushed to make them prune, because a
  purge would then leave a manifest in the bucket.
- **The button lives in the Projects to Upload card**, as a danger block
  like **Delete downloaded data**. It is disabled until sync is ready, while
  sync settings have unsaved edits, and while another action or a purge
  runs. `status.running.purge` reports a purge in memory, as push and pull
  do, so a reloaded page still shows it. A failed purge refetches the
  status, because it has switched every project off.

## Approach

1. `shared/src/api.ts`: add the `purge-incomplete`, `purge-failed` and
   `purge-running` error codes and `SyncPurgeResponse`.
2. `server/src/sync/scheduler.ts`: add `purgeNow()` and `runningPurge`,
   report it as `running.purge`, and include it in the test reset.
3. `server/src/routes/sync.ts`: add `POST /api/sync/uploads/purge`.
4. `web/src/api/client.ts` and `SyncTab.tsx`: add the client call, the
   danger block, the confirm dialog, the result notice, and the error text.
5. `docs/sync.md`: add the Purge bullet and qualify the "Turn a project off"
   bullet.

## Files affected

- `packages/shared/src/api.ts` — the error codes and the response type.
- `packages/server/src/sync/scheduler.ts` — `purgeNow`, `running.purge`.
- `packages/server/src/routes/sync.ts` — the route.
- `packages/web/src/api/client.ts`, `packages/web/src/pages/settings/SyncTab.tsx`
  — the button and dialog.
- `docs/sync.md` — the Purge bullet.
- `packages/server/test/sync-routes.integration.test.ts` — route tests.

## Testing

Route integration tests against the fake S3, extending
`sync-routes.integration.test.ts`:

- After a real push, the purge answers 200 with the counts. Every project is
  off and this machine's prefix is empty. `bucket.json` and another
  machine's objects stay, and `lastPushError` is cleared.
- A Push now made while the purge is held mid-delete leaves no manifest
  behind.
- A failed delete answers 502 `s3` and leaves the projects off. A second
  purge empties the prefix.
- Before setup, the route answers 409 `not-configured`.

Then `npm test`, `npm run typecheck`, the lint, and a screenshot of the Sync
tab dialog via the `verify` skill.

## Risks / open questions

- A long purge holds the HTTP request open. There is no request timeout on
  either side, and the dialog shows it as busy.
- A push requested during a purge waits for it, so Push now can look busy
  for as long as the purge takes.
- A purge waits for a push already running (0113), so during a large upload
  the request stays open until that push ends. Aborting the push instead is
  a possible follow-up.
