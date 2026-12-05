# 0103 — Sync: multi-root indexing and machine identity

- **Status:** done
- **Date:** 2026-12-05
- **PR:** <https://github.com/vladar107/claudescope/pull/148>

## Context

Card 1 of [0102](./0102-cross-machine-sync.md) (Kaneo CLA-14). Every connector
reads one local root through `AgentConnector.sourceDir` and `discover()`, and
the index has no notion of a machine. The sync download (a later card) writes
other machines' files into `~/.claudescope/mirror/`; this card makes the
indexer read them, tags every file and session with its machine, and keeps
remote sessions out of the places that only make sense locally. No sync code
is involved: tests build mirror fixtures by hand.

## Goal

A file placed under `~/.claudescope/mirror/<machineId>/<agent>/<rootName>/`
in the layout of that agent's native root is indexed as a session of that
machine, and nothing else in the app changes for a single-machine user.

## Decisions

- **Mirror layout is the contract with the download card.**
  `mirror/<machineId>/machine.json` holds `{ id, name }`, and
  `mirror/<machineId>/<agentId>/<rootName>/` holds a native-shaped root. The
  `<rootName>` level amends 0102's layout, so Antigravity's two roots stay
  apart. Mirror input is untrusted: `machine.json.id` must equal the dir name,
  and a dir whose id is the local machine id is skipped. A present dir with a
  missing or unreadable `machine.json` counts as a failed discovery for every
  agent of that machine, never as a deletion; only an absent dir is one.
- **Roots are named, and connectors declare local roots only.**
  `AgentConnector` gains `roots(): SourceRoot[]` (`{ name, path }`), and
  `discover(root)` walks one root. The indexer derives each mirror root as
  `mirror/<id>/<agent>/<name>` and tags `machineId` on every
  `DiscoveredFile`. Antigravity has two
  roots (`cli`, `app`), every other connector one. `sourceDir` stays for
  display and detection. opencode declares no sync support, so it gets no
  mirror roots.
- **Per-root state is keyed by root.** Codex's `listRollouts()` cache and
  `getCodexContext()` resolve the root that contains the file and walk only
  that root, so a mirror's subagents link to their own parents.
- **Discovery failures are isolated per (connector, machine).** A mirror root
  that throws must not prune local sessions, and the reverse. The prune uses
  that key. The normalize cache is keyed by agent only
  (`cache/<agent>/sha1(path)`), so its sweep skips an agent when any of its
  roots failed.
- **Local identity.** `~/.claudescope/machine.json` holds `{ id, installNonce }`,
  created once, owner-only, through `ensureStateDir()` and `STATE_FILE_MODE`.
  The local name is the `machineName` setting (env
  `CLAUDESCOPE_MACHINE_NAME`, default `os.hostname()`).
- **Machine on rows.** `files.machine_id`, `sessions.machine_id`, and a
  `machines` table (`id`, `name`, `is_local`) refreshed every pass from the
  local identity and the mirror `machine.json` files. `SCHEMA_VERSION` bump.
- **One copy per session wins.** When a session id appears in files from more
  than one machine, only the highest-priority machine's copy is indexed:
  local first, then remote by machine id. Ownership resolves through
  `events JOIN files`, since `events` has no machine column. The rule applies
  per (file, session id) on the staged rows; NULL or empty session ids are
  never shadowed. Both directions:
  - A losing load drops those staged rows and records
    `(file_path, session_id)` in a new `shadowed_sessions` table.
  - A winning load deletes the loser's rows for that session (events,
    compactions, aux), records them in `shadowed_sessions`, and returns the
    affected session ids so `editSessions` and `derivedDirty` see them.
  - `files.session_id` reflects only the rows that remain (NULL when all were
    shadowed). Every existing reader of `files WHERE session_id = …`
    (`session-loader.ts`, `fingerprint.ts`, `routes/live.ts`,
    `rebuildSessions`) therefore stays correct untouched.
  - When a winning file is removed, the files listed in `shadowed_sessions`
    for its sessions get `mtime_ms = -1`, persisted and mirrored into the
    pass's `existing` snapshot, so they reload even if their root failed
    discovery that pass.
  The usage election alone is not enough: it dedups cost by `message_id`, but
  message, tool, and session counts would double.
- **Remote sessions are local-only exclusions.** The Live snapshot takes
  candidates from local files only, and the session route skips
  `buildResumeInfo` for a remote session.
- **Agents seen only in a mirror** stay undetected in `detectedConnectors()`
  (`existsSync(sourceDir)`) here; Card 2 decides how the UI lists them.
- **The sync-files hook.** `AgentConnector.sync?` declares, per transcript
  file, the companion files to upload, and, per root, the shared
  cross-project files with a filter that keeps only the lines of selected
  sessions. Implemented here (the uploader is a later card) so the rule test
  covers every connector from the start.

## Approach

Tiers from Jev's `plan-tier` preset unless stated. Waves run in order; wave 3
chunks run in parallel. All schema changes land in A2, so there is one
`SCHEMA_VERSION` bump.

### Chunk A1 — named roots, local behaviour unchanged (wave 1)

`roots()` and `discover(root)` for every connector; the indexer iterates
local roots; Codex's `listRollouts()` cache and `getCodexContext()` keyed by
the root that contains the file.

- Tier: complex (Jev 1.00, chunk A before the split). Depends on: nothing.
- Acceptance: no behaviour change; the full suite and typecheck pass
  unchanged.

### Chunk A2 — identity, schema, mirror roots, isolation (wave 2)

Machine identity file and `machineName` setting; mirror-root derivation and
`machine.json` validation; per (connector, machine) failure isolation and the
cache-sweep skip; all schema (`files.machine_id`, `sessions.machine_id`,
`machines`, `shadowed_sessions`, version bump); a shared mirror-fixture test
helper the wave-3 chunks reuse.

- Tier: complex (Jev 1.00, chunk A before the split). Depends on: A1.
- Acceptance: a mirror fixture per synced connector indexes with the right
  `machine_id`; Codex subagents link inside a mirror root; a throwing mirror
  root keeps local sessions and the reverse; a mirror dir with a torn
  `machine.json` keeps its machine's sessions and cache; a `machine.json`
  whose id differs from its dir, or equals the local id, is skipped; the
  identity file is mode 0600 and stable across restarts; a single-machine
  index has one `machines` row and unchanged session counts.

### Chunk B — one copy per session (wave 3)

The shadowing rule in `loadFile` and the removal path, in `data/index.ts`.

- Tier: complex (Jev 1.00). Depends on: A2.
- Acceptance (own test file): local then mirror and mirror then local both
  index the session once; transcript, message count, tool count, cost, and
  `size_bytes` equal the local-only index; a multi-file session (subagents)
  is shadowed as a unit; removing the local file restores the mirror copy
  within two passes, also when the mirror root failed discovery on the
  removal pass; two remote copies keep the lower machine id.

### Chunk C — sync-files hook and its rule test (wave 3)

The hook on `AgentConnector`, implementations for the seven synced
connectors, and a rule test, in `connectors/*`.

- Tier: complex (Jev 0.62, below threshold; decided complex because the
  filters are a privacy boundary). Depends on: A2.
- Acceptance (own test file): a registry-walking test fails for a synced
  connector without the hook; for every connector, a fixture root with two
  sessions filtered for one emits no line of the other in any shared file,
  and its companions are the files that connector reads for that session;
  a mirror built from the hook's output (filtered Junie `index.jsonl`,
  Antigravity `history.jsonl`, companions) indexes with the right `cwd`.

### Chunk D — local-only exclusions (wave 3)

Live candidates from local files only; the session route skips resume for a
remote session; a rule test that memory, skills, subagent definitions, and
extensions never read a mirror dir.

- Tier: simple (Jev said complex at 0.89; overridden because once A2 lands
  this is two filters and a test following existing patterns).
  Depends on: A2.
- Acceptance (own test file): a mirror file with a fresh mtime never appears
  in Live; the session API returns no resume info for a remote session; the
  rule test passes and fails when a mirror skill dir is wired in.

Wave 3 chunks touch disjoint source files: B `data/index.ts`, C
`connectors/*` (not `resume.ts`), D `data/live-snapshot.ts` and
`routes/sessions.ts`.

## Files affected

- `packages/server/src/connectors/types.ts`, every connector — roots,
  `discover(root)`, the sync hook.
- `packages/server/src/connectors/codex/normalize.ts` — per-root context.
- `packages/server/src/settings.ts`, `config.ts` — `machineName`, identity
  file, mirror dir.
- `packages/server/src/db/schema.ts` — machine columns, `machines`,
  `shadowed_sessions`, version bump.
- `packages/server/src/data/index.ts` — roots, failure isolation, machine
  columns, shadowing.
- `packages/server/src/connectors/ndjson-cache.ts` — sweep skip on a failed
  root.
- `packages/server/src/data/live-snapshot.ts`, `routes/sessions.ts`.
- `packages/server/test/*` — fixtures and tests above.

## Testing

`npm test` and `npm run typecheck` in the worktree; the tests listed per
chunk. Fixtures live in a temp dir and never touch a real agent source or the
real `~/.claudescope`.

## Risks / open questions

- Antigravity resolves `cwd` from `history.jsonl` next to each root; the
  mirror must carry the filtered copy at the same relative place.
- `titles` is session-keyed with replace semantics: a losing copy must never
  write it. Ownership is therefore resolved over the staged event and aux
  session ids together, before any aux insert.

### Accepted limitations

- Junie's pasted images live in `~/.junie/clipboard-images/`, outside the
  sessions root, so mirrored Junie sessions show no pasted images.
- A Grok parent's `subagents/<child>/` dir without a `meta.json` uploads
  nothing, so that child shows as its own top-level session in the mirror.
- Filtered shared files carry each kept JSONL entry re-serialized, not
  byte-for-byte.
- After a regenerated local identity, files tagged with the old local id
  rank as remote until they reload.
- A higher-ranking machine's file holding a fragment of a session (one stray
  row, an orphan subagent file) hides the full copy from a lower-ranking
  machine. It needs a session copied by hand between machines.
- On multi-machine indexes the shadow lookup costs about 6 ms per loaded
  file (measured on a synthetic 2.4M-event index); single-machine indexes
  skip it.
