# 0172 — Subagent reports are not user messages

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#277](https://github.com/vladar107/claudescope/pull/277)

## Context

When a background subagent of Claude Code finishes, its report is added to the session as a
user record with `isMeta: true`: the line `Another Claude session sent a message:`, an
`<agent-message from="…">` tag with a frame and the indented report, and a notice for the
model. The session page showed all of it as typed by the user, and Live did not find the
report, because it expected the tag at the start.

A subagent's transcript now ends with a `SubagentHandback` call instead of a text. Live took
that as still working until the file had been quiet for 90 seconds.

## Goal

The page shows the report as a folded message from the subagent, without the text around it.
Live lists the report, and a run that delivered it is done at once.

## Decisions

- **`isMeta` decides, not the words** — a user can type or paste the same text. The thread
  therefore carries the flag, and the page asks for it also when the text starts with the tag.
- **One parser in `shared`** — the page and the connector must agree on what a report is.
- **The raw text stays in the thread** — search counts it, and a match opens it in full, as
  for slash commands.
- **Messages of other sessions fold too** — they have the same first line and flag.
- **The connector says what a delivered hand-back is** — `data/` names no agent. An answer
  other than a success keeps the 90 second rule.
- **Live lists each delivered hand-back once** — from its record, or else from the call. A
  report that arrives during a turn is not in the thread, a resumed run reports again, and
  the last text of the run is not its result.
- **A launch result that only points to the report is not one** — a foreground launch then says
  that the report was delivered as a message.
- **Only a hand-back is a result in Live** — a message sent during the run is listed by the
  call that sent it.
- **No `indexRevision` bump** — nothing that is indexed changes.

## Testing

Unit tests for the parser, the thread, the run state and the list of messages. The page is
checked in a browser with an invented session.
