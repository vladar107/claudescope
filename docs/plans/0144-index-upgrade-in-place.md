# 0144 — Keep the index over an upgrade

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/220

## Context

A changed `SCHEMA_VERSION` or DDL made the first start discard the index and read
every transcript again. Measured from schema 41 to 42: 426 s for 3,072 files,
during which the app showed only the sessions read so far. Schema 42 changed two
connectors, yet every agent was read again.

## Goal

After an upgrade the app shows every session at once, and reads again only what
the upgrade changed.

## Decisions

- **Reload in place, not into a second index** — a pass already swaps one file's
  rows at a time, so old rows can serve until their file has been read. A second
  database file would need a second set of connections and would show no new
  sessions until the switch.
- **A changed DDL migrates the tables** — tables whose definition differs are
  recreated and the shared columns copied, in one transaction, before anything
  else uses the connection. New columns hold their default until the file is
  read. If the migration fails, the index is discarded as before.
- **`indexRevision` per connector** — a change to one agent's rows reads only
  that agent's files. `SCHEMA_VERSION` stays for changes that affect every agent.
- **`files.indexed_at IS NULL` marks an outdated file** — nothing read the
  column, so the DDL is unchanged and this release itself reloads nothing.
  `mtime_ms` could not carry the mark, because Live reads it.
- **Slices of 10 s** — each pass loads changed files first, then outdated ones
  for up to 10 s, then finalizes. New sessions and a pause wait for one slice, not
  for the whole reload. A shutdown does not wait for the slice; the files of an
  unfinished one stay marked. The lifecycle runs passes back to back.
- **No release note** — nothing is missing during the reload, and the Projects
  page says that the index is being updated.

## Approach

1. `db/migrate.ts`, called from `prepare()` when the signature differs.
2. `data/indexing/outdated-files.ts` marks files by connector revision; the pass
   loads them in slices, the files of one session together.
3. `indexer-lifecycle.ts` repeats passes until no outdated file is left.
4. `IndexingProgress.reload` and its label on the Projects page.

## Files affected

- `packages/server/src/db/{duckdb,migrate,schema}.ts`
- `packages/server/src/data/indexing/{index,outdated-files}.ts`
- `packages/server/src/indexer-lifecycle.ts`
- `packages/server/src/connectors/types.ts` and each connector's declaration
- `packages/shared/src/api/system.ts`, `packages/web/src/pages/browse/BrowsePage.tsx`

## Testing

Integration tests for the migration, the slices, a single connector's revision,
a file that moves to another session, a pause, a failed finalize and a restart in
the middle; the end result is compared with a fresh build.

Measured on a copy of a real index (about 990 files, 3.8 GB, 111 sessions):

| Case | All sessions visible | Reload finished |
| --- | --- | --- |
| Every agent, before (index discarded) | 310 s | 310 s |
| Every agent, in place | 2 s | 270 s |
| Two connectors (12 files) | 2 s | about 10 s |

Recreating `events` for a changed DDL (180,000 rows) takes 2.4 s. After the
reload the index equals a fresh build, except for transcripts written meanwhile.

## Risks / open questions

- When a future version stops producing a title or PR link for a session with
  several files, the old one stays: the index does not record which file gave it.
- Until a file has been read again, its rows show the old values, and a new
  column shows its default.
- A reload prices the files it reads at the current rates, as a rebuild did, but
  now possibly for one agent alone.
