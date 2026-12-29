# 0146 — Share, limit and stream session loads

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/224

## Context

Fourteen requests at once for one 1.5 GB session kill the server: every request
reads the session again, and a load goes on after its client has left. Plan
[0145](./0145-oom-refresh-cpu-and-rewrite.md) measured the fixes as prototypes.
This is the real implementation of its fixes 3, 4 and 5.

## Goal

`GET /api/sessions/:id` does not run out of memory under parallel requests, and
its answer keeps every byte it has today.

## Decisions

- **Finish the chunks before the first byte is sent.** An error while the answer
  is made still gives a 500. Sending each chunk as soon as it is ready was
  rejected: the bytes have to be kept for the other clients of a shared build
  anyway, and an error could then only cut the connection. The cost is a later
  first byte, by the time of the serialization.
- **The key of a shared build holds the files' fingerprint and the session's
  metadata.** The session page reloads when the fingerprint changes. Without it
  in the key, that reload could join a read that began before the change, and the
  page would stay old until the next one. The prototype had this gap.
- **The key order of the answer stays.** The prototype moved `thread` and
  `subagents` to the end, which its check with sorted keys did not show.
- **A finished build hands its place to the next one in the queue.** The
  prototype freed the place first, so a new request could take it and a third
  build could run.
- **The bytes stay shared until the last response has closed.** They are in
  memory for the slowest client anyway, so a request that comes while they are
  sent needs no read of its own.
- **The limit covers building, not sending.** A client that reads slowly would
  otherwise hold one of the two places for as long as it likes.
- **The eight connectors with synchronous readers check the signal before each
  file.** They read a file whole, so there is no moment inside a file at which
  the server could notice that a client has left. Follow-up card 10 of 0145
  covers those readers. Without a signal nothing pauses, so the indexer and Live
  read as before.

## Approach

1. `LoadSessionOptions.signal`, checked by all nine connectors.
2. `sharedAnswer`: one build for equal requests, two builds at a time, stop when
   the last client has gone.
3. `answerChunks`: the answer as buffers, one thread item at a time.
4. The route joins the three and sends the buffers with their total length.

## Files affected

- `packages/server/src/data/sessions/shared-answer.ts`, `answer-chunks.ts`: new.
- `packages/server/src/connectors/read-each.ts`: new, the check before each file.
- `packages/server/src/connectors/*/`: `loadSession` takes the signal.
- `packages/server/src/data/sessions/loader.ts`: the `signal` option.
- `packages/server/src/routes/sessions.ts`: the route.

## Testing

- `npm test`, `npm run typecheck`.
- The bytes of the answer, compared with the unchanged code's on real sessions.
- `parallel_session_load` in `npm run bench`, and on real data with `--corpus`.

## Results

The 1.5 GB screenshot session of 0145, with `--corpus --parallel 14`. The machine
ran other work at the same time, so memory and CPU say more than time.

| Load | Before | After |
| --- | --- | --- |
| 14 page requests at once | 520 s, CPU 597 s, 1,342 MB | 12 s, CPU 17 s, 339 MB |
| 14 inline requests at once | crash at 4.1 GB heap | 56 s, CPU 25 s, 893 MB |
| One inline request | CPU 24 s, 2,327 MB | CPU 24 s, 884 MB |
| Longest stop of the event loop, one inline request | 9.1 s | 0.16 s |
| CPU of an abandoned page load, share of a whole one | 85% | 11% |

The answers of 114 real Claude Code and Codex sessions, with six queries each,
have the same status, content type, length and bytes as before.

## Risks / open questions

- The bytes of an answer stay in memory until its slowest client has read them.
- The fingerprint covers the indexed files. A Grok or pi subagent file that no
  pass has seen yet can be missing from an answer whose read began before the
  file appeared. An open page reloads once the file is indexed.
- Two builds of huge sessions make the page of a small session wait.
