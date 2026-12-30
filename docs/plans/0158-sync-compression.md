# 0158 — Compress synced transcripts before they are encrypted

- **Status:** done
- **Date:** 2026-12-30
- **PR:** <https://github.com/vladar107/claudescope/pull/248>

## Context

Kaneo CLA-94. Sync uploads each transcript as segments of up to 8 MB, sealed
with AES-256-GCM but not compressed. Encrypted data does not compress, so it has
to happen before `seal`. On random samples gzip made 126 MB downloaded from
other machines 3.8× smaller, and 219 MB of one Mac's Claude Code transcripts
1.7× smaller.

## Goal

New uploads are compressed by default. Existing uploads stay valid, and nothing
is uploaded again.

## Decisions

- **gzip, not zstd.** `node:zlib` has zstd since Node 22.15.0, and the oldest
  supported version is 22.13.0.
- **Recorded per segment.** A manifest segment gets an optional
  `compression: 'gzip'`; without it the segment is plain. One file can hold both
  kinds. `size` and `sha256` stay those of the plain bytes, because the split
  into segments and the append of new lines depend on them.
- **A segment that gzip does not make smaller is stored plain.** This also keeps
  a compressed segment within the size limit of a plain one.
- **Version 2 only when needed.** A manifest with a compressed segment has
  `formatVersion` and `minReaderVersion` 2, so versions up to 0.35.0 report
  `too-new` and keep their mirror. Any other manifest keeps version 1. A
  compressed segment in a version 1 manifest is invalid.
- **`bucket.json` stays at version 1.** It shares the constant `FORMAT_VERSION`.
  Raising it would lock older versions out of every new bucket.
- **The setting affects only uploads.** `syncCompress`
  (`CLAUDESCOPE_SYNC_COMPRESS`), on by default, is read at each push. Readers
  never look at it.
- **The decompressed size is limited to `MAX_SEGMENT_BYTES`**, because bucket
  content is untrusted. A segment over it, or one that does not decompress, is
  reported as `hash-mismatch` and skips only its file.

## Approach

1. `sync/segment.ts` packs and unpacks a segment. Both readers use it: the
   download, and the push that reads back its own shared files.
2. `sync/format.ts` parses `compression` and derives the manifest's versions
   from its files. The upload derives them again after the segments are up,
   because a failed file or a segment that did not shrink can change them.
3. The setting, its row in the Sync tab, and the docs.

## Files affected

- `packages/server/src/sync/segment.ts`: new.
- `packages/server/src/sync/{format,upload,upload-select,download,scheduler}.ts`,
  `packages/server/src/settings.ts`.
- `packages/web/src/pages/settings/SyncTab.tsx`.
- `docs/sync.md`, `docs/configuration.md`.

## Testing

`npm test` and `npm run typecheck`. Against the fake S3 server: round trips with
the setting on, off and changed between pushes, no new upload after a change,
`too-new` for a reader of version 1, and a segment that expands past the limit.

## Risks / open questions

- The default is on, so a machine on 0.35.0 or older stops getting updates from
  an updated machine after that one's next upload, until it is updated too.
- Turning the setting off does not bring those machines back: segments that are
  already compressed stay in the manifest until the uploads are purged.
- The bucket size in the Sync tab is the size before compression. The real one
  needs the stored size of each segment in the manifest and in the mirror state.
