# 0111 — Sync: scheduling, settings, and status

- **Status:** done
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/165>

## Context

Card 6 of [plan 0102](./0102-cross-machine-sync.md) (Kaneo CLA-19). Cards 4
and 5 landed `pushOnce` (`sync/upload.ts`) and `pullAll` (`sync/download.ts`)
as library calls; nothing runs them yet, nothing stores credentials or keys,
and there is no API. Card 7 builds the web Sync tab on this card's API.

Inputs: `pushOnce({ client, keys, target, projects, signal })` queues per
target with one waiter and throws typed errors (`ClonedStateDirError`,
`ManifestMissingError`, `ManifestUnreadableError`, `ManifestTooLargeError`,
`PreviousSharedFileError`); push state is already per target
(`sync/push-<hash>.json`). `pullAll({ client, keys, localMachineId, signal })`
is single-flight and returns per-machine reports; a machine mirrored here but
gone from the bucket reports `absent` and keeps its mirror. `openBucket` /
`initBucket` derive keys with async `scrypt` and return the KDF params to
pin. The index prunes a mirror machine's rows only when `mirror/<id>/` is
absent.

## Goal

With a bucket, credentials, and a passphrase set, the daemon pushes opted
projects and pulls other machines on their own intervals (5 min each), keeps
a status that survives a restart, and exposes routes for status, Push now,
Pull now, Forget machine, and Delete downloaded data. No secret ever leaves
the server.

## Decisions

- **Scalars in the settings registry; secrets and per-machine data in sync
  files.** (Advisor consult: chose this over a `secret`/`stringList` kind in
  the generic registry, because every consumer of the settings table would
  have to remember the exception, while a separate file makes a leak
  structurally impossible.) New `sync`-group defs: `syncEndpoint`,
  `syncRegion` (default `auto`), `syncBucket`, `syncAccessKeyId`,
  `syncDownload` (default off), `syncPushIntervalMs`, `syncPullIntervalMs`
  (300 000 each; 0 disables, otherwise at least 60 000 so a push can't eat the
  R2 write budget — an addition to the card, named in the PR). Env vars
  `CLAUDESCOPE_SYNC_*` win, as for every setting. Owner-only files under
  `~/.claudescope/sync/`:
  - `credentials.json` — the S3 secret access key
    (`CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY` wins).
  - `keys-<target hash>.json` — the derived keys and the pinned KDF params,
    keyed by endpoint (origin) + bucket. A bucket or endpoint edit leaves the
    new target with no keys ("passphrase needed"), never pushes with keys of
    another bucket.
  - `sync.json` — opted projects (`sessions.project_cwd` values) and
    forgotten machine ids. Per-machine data, not configuration: no env layer.
  - `status.json` — the persisted status, stamped with the target hash; a
    status for another target, or a torn file, reads as empty.
  The passphrase is never stored.
- **A target change.** Each run snapshots client, keys, target, and projects
  once at its start, so a settings edit mid-run never mixes two buckets. Push
  state is already per target. The mirror is per machine id and stays as it
  is: machines missing from the new bucket report `absent` and keep their
  mirror (the existing download rule), and their ETags fail to match, so
  their manifests are fetched in full. Removing them is Delete downloaded
  data.
- **Forget machine is a local ignore list.** (Advisor consult: chose this over
  deleting the machine's bucket prefix, which destroys another machine's data
  from a reader and overlaps CLA-22's purge, and over a mirror-only delete,
  which re-downloads the stale id on the next pull.) The route persists the id
  to `sync.json`, aborts a running pull (its own controller only, never a
  push's), and answers 202. Under the mirror lock the dir is renamed to a
  unique name in `sync/trash/` (same filesystem, atomic, and the index never
  sees a half-deleted machine) and removed from there; a reindex pass then
  prunes its rows and normalize cache. A failed rename (Windows EPERM/EBUSY
  while a pass has a file open) is retried by the next sweep, not reported as
  an error. Every pull tick and the boot sweep leftover forgotten dirs and
  trash. `pullAll` gains `exclude`.
  Status lists forgotten ids; the unforget route removes the entry and the
  next pull fetches the machine again.
- **Delete downloaded data needs download off.** With download on the next
  pull would bring it all back: 409 `download-on`, or
  `download-forced-by-env` when the env var forces it. The check is repeated
  under the lock. The same rename-to-trash removes `mirror/`, then a pass runs.
- **Bucket setup is explicit.** `POST /api/sync/passphrase { passphrase,
  create? }` opens the bucket (with the pinned params when the target has
  them). An uninitialised bucket answers 409 `not-initialized` unless
  `create: true`, so a typo can't initialise a bucket. A wrong passphrase is
  400; a KDF mismatch with the pinned params is 409. The route is
  single-flight (409 `busy`), since each call runs `scrypt`.
- **One scheduler next to the indexer poller.** `sync/scheduler.ts` owns two
  `setInterval` timers (unref'd, re-armed when an interval setting changes,
  like `rearmTimer`), Push now / Pull now, and one serial lock for pull,
  forget, and delete. Push runs only on its timer or Push now, never per
  index pass. A tick that finds a push (or pull) running is skipped, and Push
  now during a push joins it, so pushes never queue back to back. A push is
  skipped when no project is opted in and the target's push state holds no
  manifest (never pushed, or reset by a CLA-22 purge). A pull that wrote or pruned files kicks `requestPass()`.
- **Push only from the daemon.** No CLI push: push state has no file lock.
- **Shutdown aborts, it does not wait.** `stopTimers` in `shutdown.ts` also
  stops the scheduler: a stopped flag is set, timers are disarmed, and a
  stop `AbortController` aborts. Each run has its own controller chained to
  that one (`AbortSignal.any`), so a stop aborts every run and Forget aborts
  only the pull. After the flag, a run neither kicks a
  reindex pass (which would hold the drain and skip the DuckDB close) nor
  writes status; an aborted run is never recorded as an error. Push and pull
  are crash-safe by design (manifest last; staging and rename), so the drain
  budget stays the index pass's alone.
- **Status.** Persisted: `lastPush` (`at`, outcome, files and segments
  uploaded, bytes uploaded, skipped-file count), `lastPull` (`at`, per machine
  status and skip reason, bytes downloaded, files written and pruned),
  `lastError` per direction as `{ code, message, at }`, and bucket size.
  In memory only: `running` flags. Errors map to codes with fixed messages
  (`cloned-state-dir`, `manifest-missing`, `manifest-unreadable`,
  `manifest-too-large`, `previous-shared-file`, `clock-skew`, `s3` with the
  S3 error code and HTTP status, `network`, `not-configured`,
  `passphrase-needed`, `unknown`); a raw error message, which can carry the
  endpoint or key id, never reaches status. Bucket size, labelled
  approximate: plaintext segment sizes in this machine's manifest (push
  state) plus file sizes in the `.sync-state.json` of each machine the last
  pull reported from the current target (not `absent`), so a previous
  bucket's mirrors are not counted; grace-period segments and forgotten
  machines are not counted either, and no list call is made.
- **API shape** (`routes/sync.ts`, all behind the existing mutation guard):
  `GET /api/sync` →
  `{ machineId, target: { endpoint, region, bucket, accessKeyId } | null,
  secretSet, keysSet, missing: string[], download, pushIntervalMs,
  pullIntervalMs, projects: string[], forgotten: { id, name? }[],
  status: { running: { push, pull }, lastPush?, lastPull?, bucketBytes } }`;
  `POST /api/sync/push` and `/pull` (202); `PUT /api/sync/credentials
  { secretAccessKey | null }`; `POST /api/sync/passphrase`; `PUT
  /api/sync/projects { projects }`; `POST` / `DELETE
  /api/sync/machines/:id/forget`; `POST /api/sync/mirror/delete`. Bodies with
  the passphrase or secret are never logged or echoed, and 4xx messages are
  fixed strings.

## Approach

Waves of at most three workers; each chunk carries its own tests. A review
runs between waves.

### Wave 1

1. *Settings and sync files* (Opus; Jev complex 0.88). Sync defs in
   `settings.ts` with a per-def minimum for the intervals; `sync/config.ts`
   for `credentials.json`, `keys-<hash>.json`, and `sync.json` (atomic
   writes, `STATE_FILE_MODE`, `ensureStateDir`), the target hash, and
   `syncReadiness()` (what is missing). The `GET /api/sync` types in
   `packages/shared`. Acceptance: env beats file for every sync scalar and the
   secret; keys saved for one target are not returned for another; files are
   owner-only (POSIX checks skipped on Windows); an interval of 30 000 is
   rejected, 0 and 60 000 accepted.
2. *`pullAll` exclude* (Sonnet; Jev simple 0.79). `exclude?: ReadonlySet<string>`
   in `PullOptions`: excluded ids are neither fetched nor reported `absent`.
   Acceptance: a test in `sync-download.test.ts` where an excluded machine in
   the fake bucket writes nothing and is absent from the report.
3. *Status store* (Opus; my call, see below). `sync/status.ts`: the persisted
   status (target-stamped, torn file reads empty, atomic owner-only write),
   error-to-code mapping with fixed messages, and the bucket-size sum.
   Acceptance: each typed push error and an `S3Error` map to their codes; a
   message containing a planted endpoint and key id never appears in the
   mapped status; a torn or other-target `status.json` reads empty; bucket
   size sums a push-state manifest and two mirror sync-state files.

### Wave 2

4. *Scheduler, forget, and delete* (Opus; Jev complex 0.97).
   `sync/scheduler.ts`: timers, lock, stop flag, per-run controllers,
   snapshot per run, Push/Pull now, forget, unforget, delete downloaded
   data, and the sweep of forgotten dirs and trash; wiring in `index.ts`
   (after `startIndexer`) and `shutdown.ts`; re-arm from
   `routes/settings.ts` on an interval change. Tests get keys by calling
   `initBucket` on the fake S3 and saving them through chunk 1's
   `sync/config.ts`. Acceptance, against the fake S3 with fake timers:
   several index changes inside one interval produce one push; a tick while
   a push runs is skipped; Push now during a push joins it; status survives
   a module reload; a push error lands in status with its code; after stop,
   a pull finishing late neither kicks a pass nor writes status; a forgotten
   machine is persisted before its mirror goes, is not pulled again, and its
   sessions leave the index; a pull after a Forget still runs; a failed
   trash rename is retried on the next sweep; a target change gives
   `passphrase-needed`.
5. *Setup service* (Opus; my call: it handles the passphrase and the
   secret). `sync/setup.ts`: passphrase setup (open, create, single-flight),
   credentials, and opted projects, over chunk 1's files. Acceptance:
   open, create, uninitialised without `create`, wrong passphrase, busy,
   pinned-params mismatch, and a changed target, against the fake S3.

### Wave 3

6. *Routes* (Opus; my call: thin, but secret hygiene needs care).
   `routes/sync.ts` over the scheduler and setup service. Acceptance: no
   response, 4xx body, or `status.json` contains the planted secret,
   passphrase, or key bytes (checked on every route and on `/api/settings`);
   each setup outcome maps to its status code; delete downloaded data
   answers 409 with download on (both codes) and removes mirror and rows
   with it off; unforget pulls the machine again.
7. *Live test and docs* (Sonnet; Jev simple 0.98).
   `sync-schedule-r2.live.test.ts`, gated like `sync-upload-r2.live.test.ts`
   (`CLAUDESCOPE_R2_LIVE=1` + `~/.config/claudescope-r2-test.env`), driving
   the scheduler directly: Push now, Pull now as a second machine id,
   cleanup. It stores keys with `saveKeys` instead of running passphrase setup:
   the test bucket is shared and may already hold a `bucket.json` from another
   run, and push and pull don't read it; setup is covered against the fake S3.
   New env vars in
   `docs/configuration.md`; the new owner-only files in `SECURITY.md`.

Chunk 3 tier: not sent to Jev separately; Opus because the error mapping is
the secret boundary for status.

## Files affected

- `packages/server/src/settings.ts` — sync defs, per-def minimum.
- `packages/server/src/sync/config.ts`, `sync/status.ts`,
  `sync/scheduler.ts`, `sync/setup.ts` (new).
- `packages/server/src/sync/download.ts` — `exclude`.
- `packages/server/src/routes/sync.ts` (new), `routes/index.ts`,
  `routes/settings.ts` — sync routes; re-arm on an interval change.
- `packages/server/src/index.ts`, `shutdown.ts` — start and stop the
  scheduler.
- `packages/shared/src/api.ts` — sync API types.
- `packages/server/test/` — new tests and the live test.
- `docs/configuration.md`, `SECURITY.md`.

## Testing

`npm test` and `npm run typecheck`. The tests run against `test/fake-s3.ts`
in a sandboxed `CLAUDESCOPE_HOME`; the live test is opt-in.

## Risks / open questions

- CLA-22 (purge, plan 0113) landed first: a push waiting when a purge starts
  rejects with `PushCancelledError`, which the scheduler treats as a skipped
  tick, not an error.
- A forgotten machine that is still live is hidden until unforgotten; status
  lists it.
- No passphrase env var: a headless machine sets it up through the API.
- Pull and forget abort a GET in flight only at the client's 60 s timeout;
  the forget route does not wait for it (202).
- With download off, a failed trash move (Windows EBUSY) is retried on the
  push tick; with the push interval also 0 it waits for the next restart.
