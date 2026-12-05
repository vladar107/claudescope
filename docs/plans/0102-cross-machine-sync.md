# 0102 — Sync sessions across machines

- **Status:** in-progress
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/146>

## Context

Claudescope indexes the transcripts of the machine it runs on. People who code
on two or three machines see each machine's history in a separate Claudescope,
with separate costs and separate search. Kaneo CLA-6 asks for one view of all
of them.

Every connector reads one source root today (`AgentConnector.sourceDir`, one
settings getter per agent), `files.path` is the only file key, and nothing in
the index says which machine a session came from. The agent home dirs are
read-only, so another machine's transcripts can never be copied into them.

This plan is the design for the whole feature and its split into cards. Each
card gets its own PR, and its own plan where the card warrants one.

## Goal

A user turns sync on, picks which projects each machine uploads, and every
machine with download on shows the sessions of all machines, each marked with
the machine it came from. Search, analytics, and cost work across machines.
The storage provider only ever sees ciphertext and the metadata listed under
Risks.

## Decisions

- **Storage is any S3-compatible bucket; R2 is the test target.** One protocol
  covers Cloudflare R2, AWS S3, MinIO, and Backblaze B2. A shared-folder backend
  and the hosted `claudescope-server` (ticket Phase 2) stay out of this plan.
- **Our own S3 client, no AWS SDK.** SigV4 signing over `node:crypto` plus the
  global `fetch`, covering only `PutObject` (with `If-None-Match: *`),
  `GetObject` (with `If-None-Match`), `HeadObject`, `ListObjectsV2`, and
  `DeleteObject`. The SDK would add megabytes to a single-file CLI whose only
  runtime dependency is DuckDB.
- **Upload full transcripts; index on the receiving machine.** Rejected:
  uploading index rows or a DuckDB/Parquet export. That ties every machine to
  the same `SCHEMA_VERSION`, so every schema bump would need all machines
  upgraded together, and it freezes old parser bugs into the remote copy. Raw
  source files are the contract the connectors already parse: a parser fix
  re-applies to remote history on the next rebuild, and cost is priced with
  the receiving machine's pricing, the same as its local sessions. The
  receiving side does no full reindex; the normal incremental pass sees
  changed mirror files by mtime and size.
- **Shared files are uploaded as filtered copies, so a mirror looks native.**
  Some connectors read a fact from a file shared by every project: Antigravity
  maps `conversationId` to `workspace` in `<appDataDir>/history.jsonl`, Junie
  reads `projectDir` from `index.jsonl`. Uploading those raw would leak
  projects the user did not opt in, so the uploader writes a copy holding only
  the lines of uploaded sessions. A mirror root then has the shape of a native
  root, and connectors need extra roots but no mirror-specific reads.
  Per-session companions (Claude Code's `agent-<id>.meta.json`, Grok's
  `summary.json`, `updates.jsonl` and `subagents/`, Copilot's `workspace.yaml`
  and `files/`) are uploaded as they are. Each connector declares both through
  a new `AgentConnector` hook, so the uploader stays agent-agnostic.
- **The manifest carries machine metadata.** Machine name, home dir, and the
  cwd of each uploaded project. Cross-machine project matching gets its data
  from here. Git remotes are not uploaded: the owner judged them a needless
  disclosure, so matching uses the path relative to the home dir.
- **Upload is per project and off by default; download is one switch.** A
  project uploads only when opted in on that machine. Download pulls everything
  every other machine uploaded. Turning a project off only stops new uploads.
  Turning download off stops pulling and keeps the mirror until the user
  deletes it.
- **Only local files are ever uploaded.** Selection reads the index restricted
  to the local machine, by session root, so subagent and sidechain files
  follow their parent even when their cwd differs. A mirror file is never
  uploaded.
- **Encryption envelope.** A passphrase entered once per machine derives a
  master key with `scrypt`; HKDF derives the encryption key and the key-check
  key from it. Every object is AES-256-GCM with a random 96-bit nonce and a
  versioned header; the associated data binds the object name, machine id,
  segment index, and envelope version, so the provider cannot swap or reorder
  segments. The format version lives inside the manifest, so a newer format
  still decrypts and is reported as too new. Segment names are random 128-bit
  ids referenced only by the encrypted manifest, so the bucket shows neither
  project paths nor session ids. `bucket.json` holds the format version, the
  salt and `scrypt` parameters, and a sealed key check, and is created with
  one `If-None-Match: *` write that is read back, so two machines cannot both
  initialise the bucket. Clients enforce bounds on the `scrypt` parameters
  and pin them locally after first use, so the provider cannot downgrade or
  swap them later. The derived key is cached in an owner-only file in
  `~/.claudescope`; the passphrase is never stored.
- **Immutable segments; the manifest is the commit point.** Most transcripts
  only grow. When a file grew and the hash of its previously uploaded prefix
  still matches, only the new tail is uploaded as a new segment; otherwise the
  file is rewritten as a fresh segment. Files over a segment-count threshold
  are compacted into a fresh segment. Segment names are unique and never
  overwritten. A push uploads segments first and the manifest last. Segments
  no longer referenced by the current manifest are deleted only after a grace
  period, so a machine downloading against the previous manifest still finds
  them. A reader that gets a 404 on a segment refetches the manifest and
  retries.
- **Download never prunes on doubt.** A failed list, a failed manifest fetch,
  a decrypt or authentication error, or a manifest from a newer format makes
  the pass skip that machine. Its mirror stays as it is, the same rule as a
  connector whose `discover()` threw. Manifest paths are validated (relative,
  no `..`, inside the agent's mirror root) before anything is written. A file
  is written to a temp name and renamed into place, with its mtime set from
  the source mtime recorded in the manifest.
- **Format versioning.** Every manifest carries `formatVersion` and
  `minReaderVersion`. A client older than `minReaderVersion` skips that
  machine, reports it in the sync status, and neither prunes nor writes.
  The bucket prefix is `v1/`.
- **Machine identity is a stable id plus a configurable name.** The id is a
  UUID generated once and kept in `~/.claudescope`. The name defaults to the
  hostname, is edited on the Sync tab, and travels in the manifest. Rows store
  the id; the name is joined at read time, so a rename needs no reindex. Each
  install also has a random install nonce recorded in its manifest: a push
  that finds a different nonce under its own id refuses and reports a cloned
  state dir, instead of clobbering the other machine's manifest.
- **Local wins on duplicate session ids.** A reinstall gets a new machine id
  and then downloads its own old prefix as a remote machine. When a session id
  is both local and remote, the local copy is indexed and the remote one is
  skipped, so sessions and cost are not doubled. A "Forget machine" action
  removes a machine's mirror and index rows.
- **Mirrors live in the state dir.** Downloaded files are decrypted into
  `~/.claudescope/mirror/<machineId>/<agent>/<rootName>/`, owner-only, like
  the normalize cache. `<rootName>` keeps a connector's roots apart
  (Antigravity has two); `mirror/<machineId>/machine.json` names the machine. "Delete downloaded data" removes the mirror, the normalize cache
  entries built from it, and its index rows.
- **Mirrors feed transcripts only.** Memory, skills, subagent definitions,
  and extensions stay live reads of this machine's home dirs; a rule test
  checks that no mirror root reaches them.
- **Remote sessions are read-only views.** No resume command and no Live tab
  for them: the process and the files are on another machine. The Live
  snapshot picks candidates by `files.mtime_ms`, so the exclusion is required
  even with source mtimes restored.
- **opencode is not synced in the first version.** Its single SQLite DB holds
  every project, so it cannot be uploaded per project. Exporting canonical
  NDJSON per session is a follow-up.
- **Project matching across machines is a follow-up.** Until then a remote
  session groups by its own cwd, so machines with the same directory layout
  already merge.
- **Settings get tabs, with sync on its own tab.** The Settings page is one
  stack of cards today; sync brings enough settings to need its own tab.
- **Secrets never reach the browser or a log.** The S3 secret key and the
  derived key live in owner-only files; the settings API reports only whether
  they are set. Env vars override saved values, as for every other setting.
- **Non-goals:** passphrase change, key rotation, and revoking a lost machine.
  Losing the passphrase makes the bucket unreadable by design.

## Approach

Seven cards for the first version, two follow-ups, and a later list. Cards 1
and 3 can start in parallel; 4 and 5 can run in parallel once 1 and 3 land.

### Card 1 — Multi-root indexing and machine identity (server)

1. Machine id, install nonce, and name (default hostname).
2. `sourceDir` becomes a list of roots, each with a machine id: the local root
   plus every `~/.claudescope/mirror/<machineId>/<agent>/<rootName>/`. `discover()` walks
   each root and tags each `DiscoveredFile`. Per-root state stays per root:
   Codex's `getCodexContext()` and `listRollouts()` cache, Antigravity's two
   surfaces.
3. The sync-files hook on `AgentConnector`: per-session companions and a
   filter for each shared file. Implemented for every connector except
   opencode.
4. `machine_id` on `files` and `sessions`, a `machines` table, the local-wins
   rule, `SCHEMA_VERSION` bump (forces the rebuild the owner accepted).
5. Resume and Live exclude remote sessions; memory, skills, subagents, and
   extensions never see a mirror root.

Acceptance: integration tests with mirror fixtures for every synced connector,
including Codex subagents linking within a mirror root and a filtered Junie
`index.jsonl` and Antigravity `history.jsonl` produced by the new hook; a
fixture session id present locally and in a mirror is indexed once, from the
local copy; a mirror file with a fresh mtime never shows in Live; a rule test
walks the registry and checks that no shared-file filter emits a line of a
non-selected session.

### Card 2 — Machine on sessions in the API and UI

Machine on `SessionMeta`; a machine filter on `GET /api/sessions` and
analytics; a machine badge in session lists and the session header, hidden
while only one machine is known.

Acceptance: an integration test filters by machine; the web build passes; a
Playwright screenshot shows the badge with two machines and none with one.

### Card 3 — S3 client, envelope, and bucket format

SigV4 signer and the five operations (path-style and virtual-host URLs,
region `auto` for R2, a clear error on clock skew); the envelope above; the
manifest and segment format with `formatVersion` and `minReaderVersion`.

Acceptance: AWS's published SigV4 test vectors pass; envelope round trip;
tampering with a byte, swapping two segments, or a wrong passphrase all fail
authentication; a second bucket initialisation is refused; downgraded
`scrypt` parameters are rejected.

### Card 4 — Sync upload

Local-only selection by session root, companions and filtered shared files,
append segments, compaction, manifest last, grace-period deletion of unreferenced segments, install-nonce check.

Acceptance, against an in-process fake S3 server: a non-opted project never
leaves the machine (checked in every shared file); a mirror file is never
uploaded; appending uploads only the tail; a truncated file is rewritten;
killing a push before the manifest leaves the previous manifest valid; a
cloned state dir refuses to push; no secret appears in logs or the API.

### Card 5 — Sync download

List machines, conditional manifest fetch, segment fetch with 404 refetch,
validated paths, atomic writes with source mtimes, pruning only after a fully
successful pass for that machine.

Acceptance, against the fake S3 server: a download killed midway leaves no
partial file in the mirror; a failed list or a decrypt error prunes nothing; a
newer `minReaderVersion` skips the machine and reports it; a `../` path is
rejected; nothing is written outside `~/.claudescope`.

### Card 6 — Sync scheduling, settings, and status

Sync settings and owner-only credential storage in `settings.ts`; a schedule
next to the indexer poller with its own push and pull intervals, both 5
minutes by default; status (last push and pull, bytes, bucket size, last
error, skipped machines) persisted in the state dir so it survives a restart;
API routes for status, "Push now", "Pull now", "Forget machine", and "Delete
downloaded data".

A push never runs per index pass. Each push writes its new segments plus one
manifest, and R2's free tier allows 1M write requests (PUT, LIST) a month; a
push every 15 seconds from a busy machine would use a large share of that.
The bucket size is the sum of segment sizes in this machine's manifest and
the manifests the last pull fetched, so it costs no extra list calls.

Acceptance: env overrides saved values; the settings API never returns a
secret; status survives a restart; two changes inside one push interval
produce one push; an env-gated test runs a push and a pull against a real
bucket when credentials are set and is skipped otherwise.

### Card 7 — Settings tabs and the Sync tab

Tabs on the Settings page; the Sync tab holds the backend (endpoint, region,
bucket, access key, secret), passphrase setup with the no-recovery warning,
machine name, the download switch, intervals, the per-project upload list
(all off), status with the bucket size, and the actions from Card 6.

Acceptance: the web build passes; Playwright screenshots of the tab; a manual
end-to-end run on an R2 bucket from two machines.

### Follow-up cards

- **Match projects across machines:** by path relative to the home dir from
  the manifest, plus manual mapping of a remote project onto a local one. Needs
  Cards 5 and 2 ([0112](./0112-sync-project-matching.md)).
- **Purge this machine's uploads:** delete everything under this machine's
  prefix, for an accidental opt-in (random segment names make manual cleanup
  impractical). Needs Card 4.

### Later

opencode per-session export; a metadata-only sync level (cost and tokens
without transcript text); Live for remote sessions; key rotation;
`claudescope-server` (Phase 2, separate repo).

## Files affected

This PR adds only this plan and its index row. The cards touch:

- `packages/server/src/connectors/types.ts` and each connector — roots, the
  sync-files hook.
- `packages/server/src/db/schema.ts`, `data/index.ts`, `data/live-snapshot.ts`,
  `connectors/resume.ts` — machine columns, local-wins, exclusions.
- `packages/server/src/settings.ts`, `config.ts` — machine name, sync
  settings, credential and key files.
- `packages/server/src/sync/` (new) — S3 client, envelope, format, upload,
  download, scheduler.
- `packages/server/src/routes/*` — machine filter, sync routes.
- `packages/shared` — machine and sync types.
- `packages/web/src/pages/settings/*` — tabs, Sync tab; session list and
  header badge.
- `SECURITY.md` — what is uploaded, what the provider can see, what lands in
  plaintext locally.

## Testing

Per card, as listed under each card's acceptance. The sync cards run against
an in-process fake S3 server and never touch a real agent source dir or the
real `~/.claudescope`. The real-bucket test is env-gated.

## Risks / open questions

- **What the provider sees** despite encryption: the number of machines and
  their ids (prefix names), roughly the number of sessions (object count),
  object sizes, and when sessions grow (append timing). `SECURITY.md` lists
  these.
- **Plaintext on the receiving machine:** work transcripts land decrypted in
  the mirror, the normalize cache, and the index of every machine with
  download on. `SECURITY.md` says so, and the Sync tab says it next to the
  download switch.
- **Shared files leaking:** a new connector with a cross-project file must
  declare it through the sync-files hook; the Card 1 rule test covers the
  registry.
- **Clock skew:** SigV4 rejects requests from a clock that is far off; the
  error is surfaced as such. Ordering never uses cross-machine mtimes.
- **R2 credentials** for the manual test come from the owner and never enter
  the repo. The env-gated test reads `R2_ENDPOINT`, `R2_BUCKET`,
  `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`; the owner's test bucket
  `claudescope-sync-test` deletes objects after one day.
- **opencode left out:** "full transcripts" covers every agent except
  opencode in the first version (confirmed by the owner).
