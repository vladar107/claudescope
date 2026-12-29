# 0149 — Claude Code reader: cut image data and skip unused records

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/228

## Context

Reading and parsing the transcripts is nearly all of a session load, and most of
the parsed bytes are thrown away afterwards: image data and the records that the
thread does not use. Plan [0145](./0145-oom-refresh-cpu-and-rewrite.md) measured
both fixes as prototypes. This is the real implementation of its fixes 1 and 2.

## Goal

The page request reads a large Claude Code session in much less time and memory,
and every answer keeps every byte it has today.

## Decisions

- **Every long `"data":"…"` value is cut, and a mark stays in its place.** After
  parsing, a mark that is still there stood for data the answer keeps, such as a
  PDF, an SVG or a tool's input. That line is then parsed again as a whole. The
  prototype put an empty string there and lost such data. Looking at the
  neighbouring keys instead was rejected: a tool's input can hold the same keys.
- **The value is not checked to be base64.** A value without a backslash is a
  whole JSON string, so cutting it cannot break the line, and the mark covers
  the rest.
- **A line is kept when it names a used type anywhere.** The record's own type
  can come after nested ones, so finding it exactly would need a parser. The
  cost is that some unused records are still parsed.
- **Queued prompts and images are kept too.** The thread does not use
  `attachment` records, but their images count towards the image limit of the
  inline request.
- **A line without `"type":"` is parsed.** JSON written with spaces is read as
  before.
- **Chunks of up to 8 MB only when image data is cut.** They save the joining of
  long screenshot lines. The inline request keeps 1 MB. Both are bounded by the
  file size.

## Approach

1. `namesReadType` drops a line before it becomes a string.
2. `cutLongData` and `holdsCutMark` in `parseLine`.
3. The chunk size in `parseJsonl`.
4. A rule test that fails when the thread starts to use a skipped record type.

## Files affected

- `packages/server/src/connectors/claude-code/claude-code.ts`: the reader.
- `packages/server/test/claude-code-load-session.test.ts`: tests.
- `packages/server/test/claude-code-skipped-records.test.ts`: new, the rule test.
- `CLAUDE.md`: a gotcha.

## Testing

- `npm test`, `npm run typecheck`.
- The assembled thread and subagent runs of every local Claude Code session,
  compared with the unchanged reader's, for three image limits.
- `parallel_session_load` with `--corpus` on two large sessions.

## Results

`parallel_session_load` with `--corpus`, page request, two runs each, main and
branch in turn. The machine ran other work, so CPU and memory say more than time.

| Load | Before | After |
| --- | --- | --- |
| 1.5 GB screenshot session, one | 8.2 to 11.7 s, CPU 12.6 to 17.9 s, heap 126 to 132 MB | 2.3 s, CPU 4.7 to 5.2 s, heap 81 to 85 MB |
| The same, four at once | 8.6 to 12.2 s, CPU 12.6 to 18.3 s | 2.0 to 2.6 s, CPU 4.6 to 5.2 s |
| 438 MB text session, one | 8.9 to 11.5 s, CPU 17.2 to 23.2 s, 1,033 MB | 4.5 to 4.9 s, CPU 5.5 to 5.6 s, 575 MB |
| The same, four at once | 9.3 to 14.1 s, CPU 16.8 to 24.2 s, 1,060 MB | 4.9 to 5.1 s, CPU 5.5 s, 576 MB |

- **Equal answers.** The page answer and the inline answer of both sessions have
  the same bytes as before. The threads and subagent runs of all local Claude
  Code sessions are equal too, in 2,215 comparisons.
- **Chunk size.** With 8 MB instead of 1 MB chunks the reader uses 4.8 s instead
  of 7.3 s of CPU for the screenshot session. For the text session of 589 files
  they are equal, because a chunk is never larger than its file.

## Risks / open questions

- A new record type that the thread uses must be added to `READ_TYPES`. The rule
  test covers the types of the `RawEvent` union.
- A subagent's `slug` is taken from its first record that has one. Skipped
  records can carry it too. In all 809 local subagent files with a slug, the
  kept records give the same one.
