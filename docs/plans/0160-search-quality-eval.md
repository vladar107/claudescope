# 0160. Do links between sessions improve search?

- **Status:** done
- **Date:** 2026-12-30
- **PR:** [#253](https://github.com/vladar107/claudescope/pull/253)

## Context

Agents often search the history several times before they find a session. One idea was
an index of the links between sessions: the files, branches and PRs they share. This
work measures first whether such links help.

## Result

Related sessions do not improve the results, and too few past queries name a file or a
branch to judge facets. So there is no graph index, and embeddings wait. The largest
gains come from the way words are matched, which fails in two cases:

- **Queries with a digit.** Every word must be in one message. 8 of 15 such queries
  found nothing.
- **Words that are not in Latin script.** They are not in the index. 10 of 13 such
  queries found nothing.

The table shows 58 ranked searches from 34 hunts. "Found" means that a relevant session
is among the first five results. The change is against the row named in the last column,
with a 95% interval.

| Variant | Found | Change | Against |
| --- | --- | --- | --- |
| Shipped search | 53% | | |
| Each session once | 55% | +2 [0, 5] | shipped |
| `file:`, `branch:`, `pr:` facets | 55% | +2 [0, 6] | shipped |
| Related sessions | 53% | 0 [0, 0] | shipped |
| Messages with every word first, then the rest | 64% | +10 [3, 20] | shipped |
| Words of every script | 62% | +9 [2, 17] | shipped |
| Both text fixes | 72% | +19 [9, 31] | shipped |
| Text fixes, each session once | 76% | +3 [0, 9] | text fixes |
| Text fixes, sessions ranked by the query words they cover | 86% | +14 [5, 25] | text fixes |
| Text fixes, each session once, facets | 76% | 0 [0, 0] | each session once |
| Text fixes, each session once, related sessions | 74% | -2 [-6, 0] | each session once |

- **Reformulated searches.** The order of the variants is the same in the 15 hunts where
  the agent changed its query after an answer: 50% shipped, 63% with the text fixes, 79%
  with the covered words.
- **Related sessions.** They take places from better results. In the 14 searches that
  still miss with each session listed once, no link from the first three results leads to
  a relevant session.
- **Facets.** Only 3 of 70 ranked queries name a file, branch, ticket or PR that the
  index knows. Agents did not have these filters, so past queries cannot show how they
  would use them.
- **Exact search.** 53% of 32 searches, and 59% with each session once. The text fixes do
  not touch it.

## Decisions

- **Replay real searches.** The tool reads the search calls from the Claude Code
  transcripts of the index and ranks only messages from before each call.
- **Judge a pool, not what the agent opened.** The agent could only open what the shipped
  search showed, which favours it. Judges saw the results of all variants without knowing
  which variant returned them.
- **Leave the product as it is.** The text fixes and the ranking are separate cards:
  their changes to the index and the API need their own review.
- **Keep the searches out of the repository.** They are private. The tool writes them to
  the folder given with `--out`, and refuses the folders of agents and of the running app.

## Approach

1. `search-eval/calls.ts` finds the searches and the sessions opened after them.
2. `search-eval/hits.ts` repeats the ranking with the statistics of that time. With
   `--parity` it is compared with the real search: all 108 calls gave the same sessions.
3. `search-eval/rank.ts` and `links.ts` hold the variants.
4. The run writes `pool.json`. Whoever judges it writes `labels.json`, and the next run
   uses it. Without labels, the opened sessions count as relevant.

## Files affected

- `packages/server/perf/search-eval.ts`, `packages/server/perf/search-eval/`: the tool.
- `packages/server/test/search-eval.test.ts`: tests of the parser and the variants.
- `package.json`: the `eval:search` command.

## Risks / open questions

- The set is small and comes from one person, so differences of a few points mean little.
- The judges were language models. 12 more ranked searches have no relevant session in the
  pool and are left out.
- The ranking by covered words was chosen on the same searches that measure it.
- Sessions of other machines count even if they were not synced yet at the time.
