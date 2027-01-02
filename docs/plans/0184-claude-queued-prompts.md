# 0184 — Show prompts that were typed while Claude works

- **Status:** done
- **Date:** 2027-01-02
- **PR:** [#296](https://github.com/vladar107/claudescope/pull/296)

## Context

A message that arrives while Claude Code is in a turn is recorded as an `attachment` of type
`queued_command`, not as a user record. The session page and the index left these records out,
so an answer could appear without its question.

The local transcripts hold 3,742 of them: 115 prompts of the user, 1,279 task notifications, 472
messages from subagents and other sessions, 51 from the coordinator to a running subagent, and
1,824 copies of the user's words that only give a new subagent its background.

## Goal

Such a prompt is a user turn at the place where Claude received it, on the page and in the index.
Messages that the user did not type stay recognizable.

## Decisions

- **The connector makes it a user record** — the thread, search, Live, images and the export then
  need no rule of their own.
- **Automatic messages are included** — the same message between two turns is in the thread too. The
  record's `isMeta` or its `origin` tells them from the user's: an automatic continuation has only
  the latter. A message from another session has a tag of its own here, so `isSentMessage` knows it.
- **Background for a new subagent stays out** — it would repeat the user's prompt in the search
  results once per subagent, and stand before the subagent's own prompt.
- **The place in the file decides, not the recorded time** — that is when the message was sent. The
  thread takes at least the time of the record before it. The index keeps the recorded time,
  because each of its rows must depend on its own line alone.
- **No check for a second record** — none of the 115 prompts is also a user record; only compaction
  summaries repeat them. The same words twice are two prompts.
- **`indexRevision` 2** — user rows are added. Files that are read again are scanned for secrets
  again, so `SCAN_REVISION` stays.

## Testing

Integration tests of the thread, the index and Live: a prompt, one with an image, two in one turn,
automatic messages, a compaction summary that repeats a prompt, malformed records. On real
transcripts the thread and the index query give the same user records.
