# 0161. Ranked search: words of every script

- **Status:** done
- **Date:** 2026-12-31
- **PR:** [#255](https://github.com/vladar107/claudescope/pull/255)

## Context

The search index kept only `a-z` and digits, so ranked search never found a Russian
word. Plan 0160 (PR [#253](https://github.com/vladar107/claudescope/pull/253)) measured
that this is one of the two largest gaps of the search.

## Decisions

- **A text is split first, and each word is made plain after that.** Before, the accents
  were removed from the whole text first, so the snippets needed a slow second version of
  the rule to find positions. Now the index and the snippets use one pattern.
- **Latin letters and digits stay words of their own** next to another script, as in
  "使用deploy", so they are found as before. A letter such as "ß" no longer cuts a word, as in the
  variant that plan 0160 measured.
- **Each Chinese or Japanese character is a word**, because these languages put no spaces
  between words. A whole phrase as one word would never be found.
- **A query with only Latin words uses a short pattern.** DuckDB compiles the pattern in
  every query, and the one for all scripts takes about 10 ms each time. The performance
  check of CI showed this as a ranked search that was 74% slower.
- **Words with Cyrillic letters get the Russian stemmer**, all others the English one as
  before. "й" is protected, because `strip_accents` turns it into "и" and the stemmer then
  misses the ending.
- **The hash of a document includes a revision of the word rule.** After an upgrade every
  hash differs, so the usual update writes the index again, newest text first. No
  transcript is read, and old rows answer searches until they are replaced.

## Results

A replay of the searches of plan 0160, 58 ranked ones with a known answer:

| | Before | After |
| --- | --- | --- |
| A relevant session in the first five results | 53% | 62% |
| No result, queries in another script | 10 of 13 | 3 of 13 |

One of the 3 has a digit and needs every word in one message, which is a separate fix.

On two copies of a real index with 46,000 texts, measured in turn, queries as the median
of five:

| | Before | After |
| --- | --- | --- |
| Writing the whole search index | 13.1 s | 16.0 s |
| Longest wait for a request meanwhile | 146 ms | 215 ms |
| Refresh with nothing changed | 54 to 56 ms | 53 to 63 ms |
| Ranked query in English | 60 to 74 ms | 66 to 86 ms |
| Ranked query in Russian | 26 ms, finds nothing | 98 to 105 ms |
| Index file | 152 MB | 152 MB |

## Files affected

- `packages/server/src/db/search-words.ts`: new, the word rule.
- `packages/server/src/db/search-index.ts`, `packages/server/src/data/indexing/search-index.ts`:
  use it, and hash with the revision.
- `packages/server/src/data/sessions/snippet.ts`: finds words with the same pattern.

## Risks / open questions

- There are no Russian stop words, so a word such as "как" matches many messages. Its
  score is low because it is common.
- Ukrainian and other languages in Cyrillic get the Russian stemmer too.
- Removing accents also removes the vowel signs of Hindi and the voicing marks of
  Japanese, so some different words match each other.
- "Straße" was indexed as "stra" and "e", and "Straßen" matched it through "stra". Now
  only the whole word matches, because the stemmer does not know German.
- Thai and Lao also have no spaces, but their text stays in long words.
