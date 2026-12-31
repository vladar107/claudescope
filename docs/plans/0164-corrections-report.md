# 0164. Corrections report: user turns that correct the agent

- **Status:** done
- **Date:** 2026-12-31
- **PR:** [#260](https://github.com/vladar107/claudescope/pull/260)

## Context

A user who corrects an agent several times about the same thing needs a rule in the
instructions, or a skill. The transcripts hold these moments, but nothing collects them.

## Goal

An agent or a person gets the list of corrections of one harness, with what the agent did
just before, and can draft a rule from it.

## Spike: which signals work

Each candidate ran over an index of 678 sessions from three machines, with 4,785 user turns
that a person typed. A signal ships only if at least 70% of its hits are true corrections. A
separate agent labelled 171 hits without knowing which signal found them.

| Signal | Hits labelled | True corrections | Ships |
| --- | --- | --- | --- |
| Correction phrase at the start of a turn | 48 (all) | 36 (75%) | yes |
| Turn after an interrupt | 35 (all) | 13 (37%) | no |
| Same, without questions of the agent, approvals and turns before any work | 19 (all) | 11 (58%) | no |
| Turn after a call that the user refused, or an automatic review rejected | 38 (all) | 15 (39%) | no |
| Turn after a call that a permission rule or the auto mode blocked | 32 of 75 | 3 (9%) | no |
| Turn after which the agent undoes its edit | 44 (all) | 10 (23%) | no |

- **Interrupts** are often followed by "continue", a status question or a new task.
- **Refused calls** are mostly questions that the user closed to type an answer, and blocked
  calls that the user then works around.
- **Undone edits** are mostly git commands of a normal workflow. Only 7 hits undo the text of an
  edit, and 4 of them are corrections.

What the 75% does and does not say:

- The phrases were tuned on the same sessions, because there are no others. A first list was
  right in 28 of 65 hits by my own reading; most of its false hits were "no" as an answer and "stop the server".
- With 48 hits the 95% interval is 61% to 85%. Three hits were unclear and count as false.
- All sessions are from one user. Other people may correct an agent in other words.
- Recall was not measured: a correction without one of the phrases is missing.

## Decisions

- **Only the phrase signal ships.** It needs only the user's text, which every agent records, so
  it is available for all of them and no index change is needed.
- **"No, …" and "don't …" count only when the agent's last text asks nothing.** Otherwise they
  are mostly answers. A call of a question tool counts as asking.
- **Rows that the harness wrote are skipped by a connector hook, `injectedTurnSql`:** known
  openings, and the body of a slash command, which its parent row names. Rejected: indexing
  Claude Code's `isMeta` flag, which would read every transcript again, for no hit in the spike.
- **English only.** A list for Russian had 9 hits, too few to measure.
- **Each correction shows the last tool, the changed file and the end of the agent's last text.**
  The command is not shown, because tool input is not indexed. Rejected: indexing it for every
  agent, only for this list. The link opens the message.
- **Groups by the last tool.** The app does not judge meaning. The agent that reads the list
  groups it by meaning, reads the instruction files and skips what they already say.
- **A separate endpoint, not an Insights detector.** A detector returns ranked findings with five
  examples; here the list itself is the result.
- **Text is redacted before it is clipped,** or half a credential would stay readable.

## Approach

1. `data/insights/correction-phrases.ts` and `corrections.ts`, route
   `/api/analytics/corrections`.
2. CLI command `corrections` and MCP tool `get_corrections`, with the same Markdown.
3. A section on the Insights page.
4. The `optimize` skill reads the list instead of searching for phrases.

## Testing

`npm test`, `npm run typecheck`, and the query on the index of the spike: it returns exactly the
48 labelled hits. For Claude Code it takes 0.3 s for 30 days and 0.5 s for all sessions.

## Risks / open questions

- A message that the user sends while the agent works can be stored as an attachment, which is
  not indexed, so it is not found.
- Thinking is part of the indexed text of some agents, so a question in it can hide a "no, …".
- Junie's indexed text holds the input of its tool calls, so it can show as the agent's words.
- About one listed turn in four is not a correction. The page, the tool and the skill say so.
