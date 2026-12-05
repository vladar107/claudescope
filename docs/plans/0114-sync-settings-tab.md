# 0114 — Sync: Settings tabs and the Sync tab

- **Status:** done
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/167>

## Context

Card 7 of [plan 0102](./0102-cross-machine-sync.md) (Kaneo CLA-20). Card 6
([0111](./0111-sync-schedule.md), PR #165) landed the server side: the `sync`
settings group in the registry (`machineName`, `syncEndpoint`, `syncRegion`,
`syncBucket`, `syncAccessKeyId`, `syncDownload`, `syncPushIntervalMs`,
`syncPullIntervalMs`), and `routes/sync.ts` with `GET /api/sync`, push, pull,
credentials, passphrase, projects, forget/unforget, and mirror delete. No web
UI uses any of it yet: the Settings page is one long page, and its `save()`
treats every non-path, non-number setting as a boolean, so a `string` setting
would be saved as `false`.

## Goal

The Settings page has two tabs, General (today's content, unchanged) and Sync.
The Sync tab configures and runs sync end to end from the browser: backend,
secret, passphrase (with the no-recovery warning), machine name, download
switch (with the plaintext-mirror note), intervals, the per-project upload
list (all off), status with the bucket size, and the Card 6 actions.

## Decisions

- **Tabs live in the URL** (`/settings?tab=sync`, General is the bare URL,
  `replace` on switch) with the shared `.tv-tab` buttons, as
  `AgentExtensionsPage` does. The header with Save Changes stays above the
  tabs and covers registry settings on both tabs, so one dirty count and one
  save path remain.
- **Registry settings go through the existing draft/save.** Backend scalars,
  machine name, download, and intervals are `editable` rows of group `sync`,
  rendered with `SettingRow` and saved by Save Changes (env badges and
  shadow warnings come for free). `save()` gains a `string` branch: trimmed,
  empty clears to default, like paths.
- **Secret and passphrase are separate, immediate actions**, never part of the
  draft: they go to `PUT /api/sync/credentials` and
  `POST /api/sync/passphrase`, the inputs are `type="password"`, cleared after
  each call, and never kept in state beyond the input. The page shows only
  `secretSet` / `keysSet`.
- **Passphrase flow:** "Unlock" posts `{ passphrase }`. On 409
  `not-initialized` the tab asks for confirmation (a second entry of the
  passphrase that must match, plus the no-recovery warning) and posts
  `{ passphrase, create: true }`. The no-recovery warning is always visible
  next to the field. Setup needs the backend saved first: the button is
  disabled while `missing` lists an endpoint, bucket, access key, or secret.
- **Upload list** comes from `GET /api/projects`, filtered to projects with
  sessions from the local machine (`machines` holds `SyncResponse.machineId`).
  A checkbox per project; each toggle `PUT`s the full list at once (no
  draft), so the list can't be lost to a Discard. Opted cwds with no matching
  project stay listed (unchecking removes them), so nothing opted is hidden.
  For machines with hundreds of projects (owner review of the design): opted
  projects first, then the rest by last activity, under sticky group heads; a
  filter on name and path; "Show uploaded only"; a scroll box about ten rows
  tall; an "N of M uploaded" counter; no "select all", so every upload is a
  deliberate choice.
- **Status** shows readiness (`missing`), running flags, last push and last
  pull (time, outcome, counts, bytes), the last error per direction (fixed
  message plus S3 code), the approximate bucket size, and per-machine pull
  results with names from `GET /api/machines`. The tab refetches
  `GET /api/sync` every 2 s while a run is going and every 15 s otherwise.
- **Actions:** Push now and Pull now (202, then status polling); Pull now is
  disabled while download is off. Forget machine per pulled machine, and a
  forgotten list with Undo (unforget). Delete downloaded data in a danger box
  with a `ConfirmDialog`, disabled while download is on (the server's
  `download-on` rule). Purge this machine's uploads (CLA-22) has no route and
  stays CLI-only.
- **API error codes map to fixed UI messages** in one
  `Record<SyncApiErrorCode, string>`, so the typecheck keeps it exhaustive;
  `s3` adds `syncError.s3Code`. Raw bodies are never rendered.
- **Immediate actions never run against an unsaved target.** While any `sync`
  row is dirty, the passphrase and run actions (the calls that reach the
  bucket) are disabled with "Save changes first"; Pull and Delete gate on the saved
  `SyncResponse.download`, never the draft toggle. Delete also names
  `download-forced-by-env` when the env var forces download.
- **One `SyncResponse` state with a sequence guard.** Every fetch and mutation
  takes a ticket; only the newest result is applied, so a poll that started
  before an action can't revert it. A mutation's response is applied
  directly, and the tab refetches after Save Changes.
- **Project toggles are serialised.** The list is disabled while a `PUT` is in
  flight, and each `PUT` is built from the latest server list.
- **A run is watched to its end.** After a 202 the tab polls every 2 s until
  the direction's `at` (result or error) changes or two minutes pass, so a
  run that finishes before the first poll still shows its outcome.
- **The passphrase lives only in the input** until its flow ends (the
  `create` step re-sends it); it is cleared on success, cancel, and unmount.
  Inputs use `autocomplete="new-password"` (`off` for the secret).
  `CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY` wins over a saved secret and the API
  reports no source for it, so a static note says so beside the field.
- **Forget is background work** (202): the machine moves to the forgotten
  list at once, and its mirror leaves on a later pass. The draft survives a
  tab switch, since it lives in the page, not the tab.

## Approach

One chunk, done by the orchestrator (the tab, the client, and the save fix are
one tightly coupled UI change in a few files; no worker split).

1. `api/client.ts`: `getSync`, `syncPush`, `syncPull`, `setSyncCredentials`,
   `setupSyncPassphrase`, `setSyncProjects`, `forgetSyncMachine`,
   `unforgetSyncMachine`, `deleteSyncMirror`.
2. `SettingsPage.tsx`: tab bar, General = current sections, `string` branch in
   `save()`, Sync tab gets the sync-group rows and the draft callbacks.
3. `SyncTab.tsx` (new): the sections above; `settings.css` additions.
4. Playwright screenshots against a sandboxed server.

## Files affected

- `packages/web/src/api/client.ts` — sync endpoints.
- `packages/web/src/pages/settings/SettingsPage.tsx` — tabs, string save.
- `packages/web/src/pages/settings/SyncTab.tsx` — new.
- `packages/web/src/pages/settings/settings.css` — tab and sync styles.
- `docs/plans/0114-sync-settings-tab.md`, `docs/plans/README.md`.

## Testing

`npm run typecheck`, `npm test`, `npm run build`. Playwright screenshots
against a sandboxed server (`verify` skill): General tab, Sync unconfigured,
Sync configured with status, the create-bucket confirm step, and the Delete
dialog. A check that a boolean row still saves as a boolean after the
`string` branch, and that untouched rows are not sent. The manual end-to-end run on
an R2 bucket from two machines is the owner's (credentials never enter the
repo).

Design: a design canvas of the tab and its states (unconfigured,
create-bucket confirm, unsaved-edit gating, delete dialog), reviewed by the
owner before the UI is finished.

Verified against a sandboxed server and an in-process fake S3: the whole
setup through the UI (backend saved with Save Changes, secret, passphrase on
an empty bucket through the confirm step, opt-in, Push now) ends with keys
and secret set, two projects opted, and a recorded push; Unlock is disabled
while a sync row is dirty; a General boolean saves as `{"openBrowser":false}`
and the sync save sends only the three edited strings; the draft survives a
tab switch; no page errors. Screenshots in light, dark, and narrow widths.

Plan critique (advisor): approach sound, single chunk right; its state
handling warnings are folded into the decisions above.

## Risks / open questions

- The settings save sends every dirty key in one `PUT`; a field error on a
  sync row blocks the save of General rows too. Acceptable: the error shows on
  its row, and the header counts the dirty rows on both tabs.
