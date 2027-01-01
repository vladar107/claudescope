# 0170 — Read Codex sessions that Codex compressed

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#279](https://github.com/vladar107/claudescope/pull/279)

## Context

The ChatGPT desktop app (26.1204.51411, Codex 0.176.0-alpha.10) compresses rollouts
that are a week old from `rollout-*.jsonl` to `rollout-*.jsonl.zst`. The Codex
connector found only `.jsonl`, so these sessions counted as deleted and left the index.
The Codex CLI has the same code behind the feature `local_thread_store_compression`,
which is still off there.

What Codex does, from its source (`codex-rs/rollout/src/compression.rs`):

- It writes the new file, then deletes the old one. Both keep the mtime.
- If both exist, the `.jsonl` counts.
- When a session continues, Codex restores the `.jsonl` before it appends to it.
- New files record the size of their content in the zstd header, older ones may not.
  They have no checksum.

## Goal

A session stays the same one when Codex compresses or restores it: same id, tokens and
cost, no second copy here or on other machines, and no loss when a file is damaged.

## Decisions

- **A rollout keeps its `.jsonl` path and the size of its content everywhere outside
  `codex/rollout-file.ts`.** With the real path, a compressed rollout would be a deleted
  file and a new one. Its rows would be deleted before the new file was read, so a damaged
  file would lose the session. As the mtime stays too, the index does not even read the
  file again.
- **Sync uploads the content, not the `.zst`.** Uploaded files are never removed from the
  manifest, so a new path would be a second copy on the other machines. This way nothing
  is uploaded again, and machines with an older version can still read the session.
- **One new connector hook, `compressedFile`.** Sync and the check for unreadable files
  are the only code outside the connector that opens a transcript by its path.
- **A compressed file is checked for completeness before it is used.** Node
  22.15 decodes a cut zstd file up to the cut without an error, which would replace a session with a part of it.
- **zstd from `node:zlib`, so the minimum Node version goes from 22.13 to 22.15.** An npm
  package for zstd would be a new dependency for one format.
- **No `indexRevision` bump.** The rows of a rollout do not change.

## Approach

1. `codex/rollout-file.ts` lists, stats and reads a rollout in either form.
2. Discovery, normalize, the lookup of parents and the live fingerprint use it.
3. Sync reads the content of a compressed transcript through the hook.
4. The minimum Node version in the package, CI and the docs.

## Testing

Integration tests: a rollout compressed and restored between two passes, both files at
once, a damaged file, subagents of a compressed parent, and sync before and after the
compression. By hand: an index of real compressed rollouts against one of their
decompressed copies.

## Risks / open questions

- Nothing tells a damaged file whose header is intact from a good one until it is read,
  so its session page is empty while the session stays in the lists.
- A compressed file without the content size counts with its compressed size. It is read
  once more after the compression, and decompressed at every push.
