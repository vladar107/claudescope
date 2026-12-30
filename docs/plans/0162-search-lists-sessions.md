# 0162. Search lists sessions, ranked by the query words they cover

- **Status:** done
- **Date:** 2026-12-31
- **PR:** [#256](https://github.com/vladar107/claudescope/pull/256)

## Context

`/api/search` returned the 50 best messages. The web page grouped them by session, but
the CLI and the MCP server did not, so one session took several of the few places an
agent asks for. The replay of past searches ([#253](https://github.com/vladar107/claudescope/pull/253))
measured two changes on top of the fixes to the matching of words: with each session
listed once, a relevant session is among the first five results in 76% of the searches
instead of 72%. When the rank also counts how many of the query's words the session
covers, it is 86%.

## Goal

Every client gets each session once, the best first, with the message to open.

## Decisions

- **One result per session, for all clients.** The fields of the best message stay where
  they were, so `--around` and scripts that read `--json` keep working. `moreMatches`
  has up to two more messages for the web page, and `matchCount` counts all. A
  parameter to choose between messages and sessions would leave two orders to maintain.
- **Rank = best message score × share of the query's words in the session.** The words
  can be in different messages. The best score is the highest in the session, which for a
  query with a digit may not be the score of the message shown first. With a role filter,
  only messages of that role count.
- **A message with the whole query as one text still goes first** when the query has a
  digit. It changed no result of the replay, and it keeps an identifier on top.
- **For a query with a digit, a message with every word goes first only within its
  session.** To put its session first too lowered the replay from 86% to 84%, one search,
  and the share already rewards such a session.
- **At most three messages per session.** Five made a search two to three times slower,
  because the text of each one is split into words for its snippet. The web page shows
  these three at once, so its "Show more" button is gone.
- **Exact search stays newest first**, with each session once.
- **One pass over the matches, and the texts last.** The first version of the query read
  the matches three times and took 45% longer than the search before it. To carry the
  texts through the ranking was fast in the benchmark, but slow on a real index, where a
  common word matches 24,000 messages. Now the ranking keeps row ids, and only the
  messages of the answer are read.
- **The terms of the query are found first, by a query of their own.** DuckDB plans the
  search faster with plain values. The words to mark in a snippet are found in
  JavaScript, which splits these texts anyway, so the short word pattern of
  [0161](./0161-search-every-script.md) is gone.

## Approach

1. `searchScoresSql` also returns the matched terms of each message.
2. `bestSessionsSql` ranks the sessions with their best messages, and reads the text of
   only the messages it returns. Ranked and exact search share it.
3. The CLI and the MCP server print one entry per session, with its number of matches.
4. The web page shows the sessions as they come, without its own grouping.

## Files affected

- `packages/shared/src/api/sessions.ts`: `SearchResult` and `SearchMatch`.
- `packages/server/src/db/search-index.ts`, `packages/server/src/data/sessions/search.ts`:
  the ranking.
- `packages/server/src/agent/`: the output for agents.
- `packages/web/src/pages/search/SearchPage.tsx`: the page.

## Testing

Integration tests of the order, the counts and the filters. The replay compares the
order of the real search with the measured variant.

## Risks / open questions

- The replay is small, from one person, and the ranking was chosen on the same searches.
- `search_transcripts` and `claudescope search` now count `--limit` in sessions.
- On a real index with 46,000 texts, a query of only very common words takes about 15%
  longer than before this change, 230 ms instead of 200 ms. A query with a digit is about
  10% faster.
