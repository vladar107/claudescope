# 0148 — Search index: how late ranked search may be, and a connection for reads

- **Status:** proposed
- **Date:** 2026-12-29
- **PR:** none yet, waits for the decision below

## Context

The search index rebuild is the largest cost of a refresh that
[0145](./0145-oom-refresh-cpu-and-rewrite.md) leaves: 4.4 s and 14.6 s of CPU,
at most once a minute, and every request waits for it. DuckDB's `fts` extension
can only rebuild the whole index. The card asks how late ranked search may see
new text, and whether reads need their own connection.

## Decision needed

**Replace the extension's index with our own tables, updated in every refresh.**
Ranked search would then never be behind the session list, so no delay has to be
chosen. The scores stay the same. The price is about 60 lines of our own SQL for
indexing and ranking, where the extension does it today.

If the answer is no, the best of the other variants is a rebuild every 10
minutes together with a read connection.

## Variants

CPU per minute is for one session being written, with four refreshes a minute.
It uses the 14.6 s of 0145 for a rebuild.

| Variant | Ranked search is late by | CPU per minute | Longest wait for a request |
| --- | --- | --- | --- |
| Today: rebuild at most once a minute | about 1 minute | 14.6 s | one rebuild, every minute |
| A. Rebuild every 10 minutes | about 10 minutes | 1.5 s | one rebuild, every 10 minutes |
| B. Rebuild when someone searches | nothing, but that search waits for the rebuild | 0 s without searches | one rebuild, on a search |
| C. Second small `fts` index for the last day | nothing | about 2 s, plus the full rebuilds | 0.3 s, plus the full rebuilds |
| **D. Own index, updated in place** | nothing | about 1 s | under 0.1 s |

- **B** moves the wait to the person who searches. Agents search through the MCP
  server while their session is being written, so nearly every search would pay.
- **C** ranks two indexes with different word statistics, so their scores do not
  compare. It still needs the full rebuild from time to time.
- **Fewer rows do not help.** Only 44,299 of the 446,738 events have text. An
  index over those alone took 11 to 14 s against 6 to 9 s, probably because DuckDB
  splits a small table over fewer threads. It also changed the order of the
  results.
- **Two threads instead of eight** cut the CPU of a rebuild to 13 s, against 18
  to 25 s, and it took 7.2 s. A could use that too.

## Measurements of variant D

The prototype has two tables: `search_terms` (term, document, count) and
`search_docs` (document, hash of its text, length). A refresh compares the
hashes with `events` and writes only the documents that differ.

| | `fts` extension | Own index |
| --- | --- | --- |
| Refresh with nothing changed | none, or a full rebuild | 56 ms, CPU 163 ms |
| Refresh with 20 changed rows | full rebuild: 5.7 to 9.2 s, CPU 18 to 25 s | 88 ms, CPU 239 ms |
| Refresh with 1,000 changed rows | the same full rebuild | 422 ms, CPU 581 ms |
| First build | 5.7 to 9.2 s, CPU 18 to 25 s | 12.3 s, CPU 13.7 s |
| Ranked query, six queries | 99 to 157 ms | 33 to 64 ms |
| Size of the database | 1,256 MB | 1,276 MB |

All six queries returned the same documents from both, with scores that differ
by less than 1e-15. They cover one to three words, accents, stop words, a word
added by an update, and the mode that needs every word.

**Method.** A copy of this machine's index with 446,738 events, on the machine
of 0145. Other agents were working on it, with a load of 3 to 7, so a rebuild
took longer here than the 4.4 s of 0145. Each number of variant D is one run.

## A connection for reads

| Session list while the index is rebuilt | Median | Longest |
| --- | --- | --- |
| Shared connection | 9 ms | 8,500 ms |
| Own connection for reads | 12 ms | 37 ms |

- **It works, with one catch.** `CHECKPOINT` after a rebuild fails while a read
  runs: 8 of 10 failed next to a ranked search and 5 of 10 next to a plain read.
  `FORCE CHECKPOINT` failed 0 of 10. No read failed in any run.
- **Not needed with D.** The rebuild was the cause of the waits of 4.6 to 5.1 s.
  Without it 0145 measured a longest wait of 176 ms. The rule that the indexer
  and the routes share one connection can stay.
- **Needed with A or C**, because their rebuild still blocks every request.

## Approach, if D is approved

1. Add `search_terms`, `search_docs` and the stop word list. Create them outside
   `SCHEMA_DDL`, or the upgrade would read every transcript again.
2. Replace `rebuildFtsIndex` by the update above. Write the `search_docs` row
   last and delete a document's terms before inserting them, so a crash in
   between is repaired by the next refresh without a transaction.
3. Build the index the first time in slices of 2,000 documents, so an upgrade
   does not block requests for 12 s.
4. Rank from the new tables in `searchSessions`, with the same filters and order.
5. Remove the `fts_stale` flag, `FTS_REBUILD_MIN_INTERVAL_MS`, `flushFts`, the
   `CHECKPOINT` after a rebuild and the old `fts_main_events` schema.
6. Update the search notes in `CLAUDE.md`.

The `fts` extension stays installed, because its `stem` function is still used.

## Files affected

- `packages/server/src/data/indexing/fts-index.ts`: the update.
- `packages/server/src/data/indexing/index.ts`: the call at the end of a pass.
  CLA-75 changes the same function and leaves the search part alone.
- `packages/server/src/data/sessions/search.ts`: the ranking query.
- `packages/server/src/routes/`: callers of `flushFts`.
- `docs/usage.md`, `docs/configuration.md`, `vitest.config.ts` and
  `packages/server/perf/`: mentions of the removed setting and option.
- `CLAUDE.md`, tests.

## Testing

- A test compares results and scores of the new query with `match_bm25` on the
  same fixtures.
- Tests for a changed row, a deleted file, a fork copy, and an update that
  stopped halfway.
- `fts-debounce.integration.test.ts` goes, and a test that new text is found
  after one refresh replaces it.
- `npm test`, `npm run typecheck`, and the refresh benchmark before and after.

## Risks / open questions

- We own the ranking formula. The comparison test shows when a DuckDB upgrade
  changes theirs.
- The wait of 176 ms was measured by 0145 with its refresh prototypes, not
  together with this one.
