# 0163. Secret scan: credentials in transcripts

- **Status:** done
- **Date:** 2026-12-31
- **PR:** [#259](https://github.com/vladar107/claudescope/pull/259)

## Context

Pasted keys, `env` dumps and `.env` reads stay in transcripts. The index cannot show them:
tool inputs and successful tool output are not indexed, and that is where most of them land.

## Goal

Claudescope shows which known credential formats are in which message of which session. It
never stores or shows the value, and never changes a transcript.

## Decisions

- **One pattern list in `packages/shared/src/secrets.ts`**, used by the scan and by the export
  redaction. Only known formats. Each pattern runs in JavaScript and in RE2, DuckDB's engine.
  The loose `sk-…` form stays for redaction only, because "task-list-of-the-day" matches it.
- **DuckDB filters, JavaScript decides.** A query on the loader connection returns only the
  lines of the file that one combined pattern matches, so the reading never blocks a request.
  Only these lines are parsed and matched exactly. Rejected: a query over message columns,
  which needs an SQL form of every format and misses records such as attachments.
- **A connector hook, `secretScan`,** names the file whose lines are read and turns a line into
  texts with a place. Claude Code reads the transcript itself. The other agents read their
  normalize cache, whose rows get a new field `scan_texts`, so a later rescan needs no source.
  It holds the full tool output, also where the page cuts it (FreeHand). The cache has the same
  private mode as the index.
- **A line that DuckDB cannot parse is read again in JavaScript,** as a stream. Half of an emoji
  in cut output is enough for that.
- **Five places:** user turn, assistant turn, tool input, tool output and "other record" (an
  attachment, a stored API request). The last counts only when no message of the session has the
  same secret by its last characters.
- **Two tables outside `SCHEMA_DDL`,** as `read_positions` is, so that no transcript is indexed
  again: `secret_findings` and `secret_scans`. A scan row counts only while its mtime, size and
  revision match the `files` row. A crash, a failed load or an older version of the app thus
  leaves "not scanned yet", never "clean". Added lines complete a scan only if the earlier lines
  were scanned. A failed scan keeps the older findings and is tried again less and less often.
- **The revision is a hash of the patterns and a number, `SCAN_REVISION`,** so a changed pattern
  cannot be forgotten. The number covers the texts the connectors give and also stands in the
  normalize cache: a new pattern reads the cache as it is, other texts need `prepare`.
- **The first pass after a start does not scan files it loads.** The background slices that
  follow do. The combined pattern costs about 9 s per GB, and the index should serve first.
- **Forks:** a repeated `uuid` counts once. A row marked as a copy counts only when the session it
  was copied from does not have the same secret in the same place. This is only for Insights:
  every session that holds a secret has its mark. A copy of a session on a second machine that
  the index hides has no findings.
- **A mask shows the prefix of the format and the last four characters** of long keys. Private
  keys and URLs show no end; a second one in the same record gets a number.
- **A private key needs a body.** It is also found in a diff and when `head` cut off its end, but
  code that only names the first line is not reported.
- **`findSecrets` works in windows of 1M characters,** because V8 throws on a longer word.

## Approach

1. Patterns, `findSecrets`, `redactSecrets`.
2. Connector hook and `scan_texts` in the normalize cache.
3. `data/secrets/`: scan, tables, what a session shows.
4. Indexer: findings join the swap of `loadFile` and `loadAddedLines`; rescan slices; lifecycle.
5. Detector `leaked-secrets`, with a note while sessions are not scanned.
6. Session list, session page and message marks.

## Testing

`npm test`, `npm run typecheck`, `npm run test:browser`, `npm run bench` against main, and a
sandboxed run of the app.

## Results

- A first start runs 5 more statements, about 10 ms. The benchmark repeats its first index in one
  process, so its later samples include the scan: 6.9% slower in CI, under the 10% gate.
- A pass that loads one changed file is 8 to 10% slower, because it scans what it loads.
- The first session page after a start is about 5 ms slower alone and 15 ms with four at once.
- On 300 MB of real transcripts the combined pattern matched 13 lines, so little noise is expected.

## Risks / open questions

- A normalize cache from an earlier version has no `scan_texts`. Its first scan parses the
  source again with `prepare`, which is synchronous for one file, as in every load of these
  agents. Later rescans read only the cache.
- A credential in a format without a fixed shape, such as an AWS secret key, is not found.
- Example keys in documentation and test fixtures are reported like real ones.
