# 0145 — Out-of-memory crash, refresh CPU, and a rewrite in Rust or Go

- **Status:** done
- **Date:** 2026-12-29
- **PR:** https://github.com/vladar107/claudescope/pull/222

## Context

Loading a very large session several times at once kills the server, and an
index refresh every 15 s uses a lot of CPU. The question is whether targeted
fixes are enough, or whether part or all of the server should move to Rust or
Go. This plan is the research: it measures both problems, measures each fix as a
prototype, and compares the three options. The fixes themselves are follow-up
work.

## Goal

A profile of session load and refresh on real data, the measured gain of each
fix, and a recommendation between three options: TypeScript with fixes, a native
helper, or a full rewrite.

## Recommendation

Stay on TypeScript and land the nine fixes below. Add no native helper and do
not rewrite.

- **The fixes remove the crash.** Fourteen loads at once of a 1.5 GB session
  ended with an out-of-memory crash. With the fixes they take 1.7 s at 0.4 GB
  for the page request and 16.7 s at 0.9 GB for the inline request.
- **They remove most of the cost of a session that is mostly screenshots.** One
  page load of the 1.5 GB session goes from 7.2 s to 1.5 s.
- **They remove less of the cost of a session that is mostly text.** One page
  load of a 438 MB session goes from 5.5 s to 4.3 s, and its memory from 1.3 GB
  to 0.6 GB. Four at once go from 21.4 s at 3.5 GB to 4.5 s at 0.6 GB. The next
  step for such a session is to load a subagent's thread when it is opened:
  reading the main transcript alone takes 0.25 s of the 3.3 s.
- **They remove most of the cost of a refresh.** A refresh of a typical session
  goes from 1.48 s and 4.9 s of CPU to 0.33 s and 0.69 s of CPU.
- **Go and Rust were not faster where they were tried.** Dropping image data
  from 1.5 GB takes Go and Rust 1.4 s and Node 2.2 s as a standalone filter.
  Inside a page load the helper version takes 2.3 s and the TypeScript fix
  1.5 s, for 2.5 s against 3.6 s of CPU. Parsing the 438 MB of the text session
  takes Node 2.5 s, Rust 2.8 to 3.1 s and Go 6.5 to 7.0 s.
- **A rewrite cannot speed up the refresh.** 97% of the CPU of a typical refresh
  is inside DuckDB, and a Go or Rust server would run the same statements in the
  same engine. Our TypeScript uses 0.13 s of the 4.9 s. The large transcript is
  the exception, with 6.4 s of 26.5 s in our TypeScript, and fix 9 removes that
  part.
- **A native binary has a standing cost.** A rewrite is 30,600 lines of server
  code and 42,200 lines of tests. Every option with a native binary adds eight
  platform builds to each release.

After the fixes the search index rebuild is the largest remaining cost of a
refresh. It needs a product decision and has its own follow-up below.

The advisor model reviewed this recommendation and agreed with it. It asked for
three gaps to be closed or disclosed: the daemon's refreshes are slower than the
benchmark, the equality check covers appended lines only, and the first profile
had no session that is mostly text. The third one led to fix 2 and to the JSON
parsing comparison. The first two are under "Risks / open questions".

## Method

- **Machine.** MacBook Pro, Intel i5-8279U with 4 cores and 8 threads, 16 GB,
  macOS, Node 24.24.0, `@duckdb/node-api` 1.5.3-r.3. Node's default heap limit
  here is 4,288 MB.
- **Real data.** A copy-on-write clone of this machine's Claude Code
  transcripts, local and mirror: 7.2 GB in 2,973 files and 617 sessions, with
  its own state directory and index. The agent sources, `~/.claudescope` and the
  running daemon were not touched. The other eight agents have under 5 MB of
  transcripts each on this machine, so every real-data number is for Claude
  Code.
- **Screenshot session.** The largest real session has 1.5 GB in 7 files, and
  its main transcript has 749 MB. 97% of its bytes are base64 image data.
- **Text session.** A real session of 438 MB in 589 files: a 37 MB main
  transcript and 588 subagent files. 1% of its bytes are base64.
- **Typical transcript.** A main transcript of 10.2 MB. The median here is
  2.5 MB and the 90th percentile 11.5 MB.
- **The 4.8 GB session of the card is not on this machine.** A synthetic session
  of its shape stands in for it: a 400 MB main transcript and subagent files of
  1,300, 1,300, 900, 500 and 400 MB, nearly all screenshots.
- **Refresh.** `growing_session_refresh` cuts the last lines off a transcript,
  appends them again in steps of 20 lines and runs a refresh after each step. A
  step appends 24 to 29 KB. Numbers are medians over the steps.
- **Session load.** `parallel_session_load` starts the server in a child process
  and requests one session over HTTP: once, several times at once, and once with
  a client that leaves early. Memory is the peak of the server process, sampled
  every 100 ms inside the process and every 200 ms from outside. The runs for
  this report counted the peak from the start of the server process, which
  includes opening the index. So the figures near 0.4 GB say little about the
  load itself. The figures over 1 GB and the heap figures do. The scenario now
  counts from the start of the load.
- **Split.** Time inside DuckDB is the wall time around every statement. Our
  TypeScript is the CPU time of the main thread. Disk is a plain read of the
  same files. The file cache was warm in every run, because emptying it needs
  root.
- **Two requests.** The session page sends `?images=url` and gets links to the
  images. This is the page request. Without the parameter the answer holds the
  images, which is what `claudescope session --json` gets. This is the inline
  request.
- **Noise.** The typical refresh baseline was run three times before any fix:
  1,501, 1,469 and 1,480 ms.

## Profile

### Session load

Reading and parsing the transcripts is 99% of a page load of the screenshot
session and 85% of a page load of the text session. DuckDB has no part in it.

| Phase of one page load | Screenshot session, 1.5 GB | Text session, 438 MB |
| --- | --- | --- |
| File list from DuckDB | 4 ms | 4 ms |
| Read, parse and drop unused data | 6,688 ms | 5,093 ms |
| Build the thread and the subagent runs | 12 ms | 141 ms |
| Replace images by links | 5 ms | 41 ms |
| `JSON.stringify` of the answer | 81 ms for 8.9 MB | 663 ms for 55 MB |
| Over HTTP: time, CPU, memory | 7.2 s, 11.8 s, 392 MB | 5.5 s, 12.0 s, 1,275 MB |

Reading the same files in stages shows where the first phase goes:

| Stage | Screenshot session | Text session |
| --- | --- | --- |
| Plain read from the file cache | 785 ms | 827 ms |
| Split into lines | 876 ms | 1,030 ms |
| Decode the bytes to strings | 1,830 ms | 514 ms |
| `JSON.parse` | 3,071 ms | 2,052 ms |

- **Screenshot session.** The page request throws away the image data and the
  `toolUseResult` copies, which are 97% of what it parsed.
- **Text session.** The thread is built from `user`, `assistant` and `system`
  records alone. 64% of the bytes are other records, which are parsed and then
  ignored: 39% are `attachment` records and 24% are `api-request`,
  `api-request-blob` and `api-request-shape` records. The 588 subagent files
  cost 3.8 s of the 4.1 s of reading.
- **Memory.** A load of the text session keeps 0.7 GB on the heap and 1.3 GB in
  the process. Four at once reach 2.8 GB of heap and 3.5 GB in the process.
- **Inline request.** For the screenshot session it takes 11.9 s and 2.1 GB,
  and the event loop stands still for 4.0 s while the 314 MB answer is one
  string.

### Refresh

A refresh after 29 KB were appended to the typical transcript takes 1.48 s and
4.9 s of CPU. The main thread, which is our TypeScript, uses 0.13 s. The rest of
the CPU is DuckDB on its own threads.

| Statements of one refresh | Typical, 10.2 MB | Large, 749 MB |
| --- | --- | --- |
| Read the changed file for `events` | 397 ms | 2,184 ms |
| Read it three more times for titles, PR links and compactions | 81 ms | 1,219 ms |
| Elect the usage rows, two updates over all of `events` | 270 ms | 290 ms |
| Rebuild all of `sessions` | 401 ms | 424 ms |
| File edits | 121 ms | 153 ms |
| Insert, delete and the rest | 70 ms | 80 ms |
| All statements | 1,340 ms | 4,350 ms |
| Whole refresh | 1,480 ms | 11,089 ms |
| CPU, whole process | 4,925 ms | 26,484 ms |
| CPU, main thread | 130 ms | 6,401 ms |

- The cost does not depend on how much changed. 671 ms of the typical refresh
  go to statements over every session and every event in the index, and 478 ms
  to reading 10.2 MB again for 29 KB of new lines.
- For the large transcript 6.4 s of the 11.1 s are our TypeScript. The file
  edits step loads the whole 1.5 GB session again to find its edit calls.
- The search index rebuild is not in these numbers. It runs at most once a
  minute and takes 4.4 s and 14.6 s of CPU for the 444,688 events of this index.
- A pass that finds nothing changed takes 119 ms and 130 ms of CPU for 2,973
  files.
- The first index of the 7.2 GB took 634 s, 1,308 s of CPU and 4.8 GB of memory
  at its peak. Other light work ran on the machine during that run, and the run
  was not split by layer.

With the default interval of 15 s and one session being written, the four
refreshes of a minute use about 20 s of CPU and the search index rebuild 14.6 s
more. That is 57% of one core.

## Answers to the three questions of the card

- **Does a load continue after the client has gone?** Yes. A load whose client
  left early used as much CPU as a complete load: 0.8 to 1.5 times, in ten
  runs.
- **Do parallel requests for one session repeat the same work?** Yes. Four page
  requests at once for the screenshot session take 28.7 s against 7.2 s for one,
  and 57.4 s of CPU against 11.8 s. Fourteen take 110.7 s and 324 s of CPU.
- **Does a limit on parallel loads fix the crash?** Yes, but a limit alone makes
  the clients wait. With at most two loads at a time, fourteen inline requests
  for the screenshot session finished in 181 s at 2.8 GB. Sharing one load
  between equal requests brings that to 16.9 s at 2.0 GB.

The crash was reproduced three times with unchanged code, each time as
`JavaScript heap out of memory`:

- Fourteen inline requests at once for the screenshot session, after 44 s at
  the 4.1 GB heap limit.
- Fourteen inline requests at once for the synthetic 4.8 GB session, after 47 s.
- Fourteen page requests at once for the screenshot session with the heap limit
  lowered to 600 MB, after 81 s.

Fourteen page requests at once did not crash at the default limit for a session
that is nearly all screenshots. They took 110.7 s at 1.5 GB for the real session
and 283 s at 1.2 GB for the synthetic one.

The card measured 8 s and 1 to 1.4 GB for one load, and a crash after about
fourteen. The text session here has that shape: 5.5 s and 1.3 GB for one page
load, and 3.5 GB for four. At that rate five to six page loads at once reach the
heap limit. So the card's session probably holds much text next to its
screenshots. This could not be checked without that session.

The session page does not overlap its own reloads. Every reload of the tab,
every second tab and every return to the page starts another full load, and the
server finishes each of them. An open page of a session that is being written
loads the whole session again after every change.

## Fixes and their measured gain

Each fix is a prototype behind an environment flag on the branch
`perf/cla-70-prototypes`. The prototypes are not for merging.

Every prototype was checked for equal results on real data. The session route
returned the same answer for the screenshot session and the text session. After
a replay of appended lines every column of `events`, `sessions`, `file_edits`,
`titles`, `pr_links`, `compactions` and `files` hashed equal to the unchanged
code's replay. That replay covers appended lines only. The test suite covers
more cases, and the refresh prototypes fail six of them, listed under option A.
The refresh numbers are therefore prototype numbers: the fallbacks that a real
implementation needs may cost some of the gain.

### Session load fixes

Screenshot session, 1.5 GB. Time, and peak memory of the server process.

| Fix | One page load | 14 page loads at once | 14 inline loads at once |
| --- | --- | --- | --- |
| Unchanged | 7.2 s, 392 MB | 110.7 s, 1,478 MB | crash at 4.1 GB heap |
| 1. Cut image data before parsing | 1.5 s, 390 MB | 22.1 s, 1,845 MB | does not apply |
| 3. Share a running load | 6.8 s, 339 MB | 7.1 s, 374 MB | 16.8 s, 2,017 MB |
| 4. Limit to 2 loads, stop abandoned loads | 6.8 s, 346 MB | 94.0 s, 591 MB | 180.7 s, 2,842 MB |
| 1, 3 and 4 | 1.5 s, 398 MB | 1.7 s, 385 MB | 16.9 s, 2,007 MB |
| 1, 3, 4 and 5 | 1.5 s, 370 MB | 1.7 s, 361 MB | 16.7 s, 917 MB |

Text session, 438 MB:

| Fix | One page load | 4 page loads at once |
| --- | --- | --- |
| Unchanged | 5.5 s, 1,275 MB | 21.4 s, 3,487 MB |
| 1. Cut image data before parsing | 5.3 s, 1,274 MB | 19.7 s, 3,510 MB |
| 2. Skip records the thread does not use | 4.7 s, 811 MB | 17.5 s, 1,635 MB |
| 1 to 5 | 4.3 s, 596 MB | 4.5 s, 583 MB |

Synthetic 4.8 GB session:

| Fix | One page load | 14 page loads at once | 14 inline loads at once |
| --- | --- | --- | --- |
| Unchanged | 17.6 to 22.6 s, 381 MB | 283 s, 1,221 MB | crash at 4.1 GB heap |
| 4. Limit to 2 loads | not measured | not measured | 309 s, 3,280 MB |
| 1, 3 and 4 | 2.2 s, 328 MB | 2.5 s, 317 MB | 29.3 s, 2,092 MB |

With the heap limit at 600 MB, fourteen page loads of the screenshot session
take 2.5 s with fixes 1, 3 and 4, and 98.8 s without a crash with fix 4 alone.

1. **Cut image data before parsing.** When the request wants no image data, the
   reader removes every long base64 value after `"data":"` from the bytes of a
   line, before the line becomes a string. The 1.5 GB of the screenshot session
   shrink to 80 MB before `JSON.parse`. Claude Code only. The other eight
   connectors parse their own formats with their own readers, which is
   follow-up card 10.
2. **Skip records the thread does not use.** The reader drops a line that names
   none of the types `user`, `assistant` and `system`, before the line becomes a
   string. For the text session 39,800 of 111,495 records are dropped, and the
   heap of one load falls from 715 MB to 363 MB. Claude Code only. An
   `attachment` record of a queued prompt carries images that the reader counts,
   so a real fix keeps those records.
3. **Share a running load.** Equal requests that overlap share one read and the
   bytes of one answer. All nine connectors. A first version shared only the
   thread and let each request serialize its own answer. It made fourteen inline
   loads worse, 79 s at 6.1 GB, so the answer bytes must be shared too.
4. **Limit parallel loads and stop abandoned loads.** At most two answers are
   built at a time, and a read stops when its last client has left. A load whose
   client left early then costs 12% of a complete load instead of 100%. All nine
   connectors for the limit. The early stop needs each connector's reader to
   check the signal, and the prototype has it for Claude Code.
5. **Stream the answer.** The answer is serialized one thread item at a time and
   is never one string. For one inline load of the screenshot session memory
   falls from 2,137 MB to 907 MB and the longest stop of the event loop from
   4,029 ms to 91 ms. With fixes 1 to 5 the longest stop of a page load of the
   text session is 314 ms against 1,099 ms. All nine connectors.

### Refresh fixes

Time of one refresh, and CPU of the whole process.

| Fix | Typical, 10.2 MB | Large, 749 MB |
| --- | --- | --- |
| Unchanged | 1,480 ms, CPU 4,925 ms | 11,089 ms, CPU 26,484 ms |
| 6. Read a file once | 1,420 ms, CPU 4,786 ms | 10,059 ms, CPU 21,211 ms |
| 7. Read only added lines | 1,022 ms, CPU 4,092 ms | 8,639 ms, CPU 17,118 ms |
| 8. Update only changed sessions | 888 ms, CPU 1,937 ms | 10,455 ms, CPU 23,393 ms |
| 9. Skip file edits when no edit call arrived | 1,350 ms, CPU 4,520 ms | 4,445 ms, CPU 16,013 ms |
| 1. Cut image data, in the file edits step | no change | 5,899 ms, CPU 18,878 ms |
| 7, 8, 9 and 1 | 326 ms, CPU 691 ms | 330 ms, CPU 697 ms |

6. **Read a file once.** One `read_ndjson` into a staging table feeds all four
   projections. Claude Code in the prototype. The other eight read their cache
   two or three times and can use the same staging. Fix 7 makes it unnecessary
   for appended files, so it matters for new and rewritten files only, and it is
   not part of the combined row.
7. **Read only added lines.** The indexer remembers how far it read each file,
   checks that the bytes before that point are unchanged, and loads only the
   complete lines after it. Claude Code only: the other eight normalize a whole
   file, because their rows depend on records elsewhere in the file. The
   prototype keeps the position in memory, so the first change after a restart
   reads the file in full.
8. **Update only changed sessions.** The usage election, the `sessions` rebuild
   and the fallback titles run for the sessions of the changed files only. All
   nine connectors. A pass with a removed file, a failed file, a pending relink
   or a reload still takes the full path.
9. **Skip file edits when no edit call arrived.** The step counts the rows with
   edit calls per session and loads a session only when that count changed. All
   nine connectors. When an edit call does arrive, the session is loaded once,
   and fix 1 makes that load 5 times cheaper for the screenshot session.

### Not prototyped

- **Load a subagent's thread when it is opened.** For the text session reading
  the main transcript alone takes 0.25 s, and reading all 589 files 3.3 s, both
  with fix 2. The answer would shrink with it: 55 MB today. This changes the API
  and the session page, so it is a card of its own.
- **Load only the requested window.** Building the thread, the subagent runs
  and the image links takes 17 ms of a load of the screenshot session and
  182 ms for the text session, under 4%. The cost is in reading, and the thread
  needs every event to resolve the parent chain.
- **Worker thread or child process for a load.** The reader works in chunks, so
  one page load of a screenshot session stops the event loop for at most 0.31 s.
  The text session stops it for 1.1 s, which fix 5 brings to 0.31 s. A worker
  would remove what is left, under 8% of a load.
- **Indexer off the main thread.** During refreshes the event loop was delayed
  by at most 175 ms, so a worker thread would not shorten any wait. Requests
  wait for the shared DuckDB connection instead. The session list answers in
  16 ms on an idle server. During unchanged refreshes its 95th percentile was
  284 ms and its longest wait 4.6 s with the typical transcript and 5.1 s with
  the large one. With fixes 7 to 9 the longest wait was 176 ms. The waits of 4.6
  and 5.1 s match the search index rebuild, one statement of 4.4 s, which the
  fixes do not change. A second connection for reads would remove that wait and
  was not prototyped.
- **Discovery.** A pass that finds nothing changed takes 119 ms, under 1% of
  one core at one pass every 15 s.
- **Search index rebuild.** DuckDB's `fts` extension has no incremental update.
  Every cheaper variant changes when ranked search sees new text: a longer
  interval, a rebuild only when someone searches, or a second small index for
  recent files. That is a product decision. Its saving follows from the measured
  cost: 4.4 s and 14.6 s of CPU for every rebuild avoided.

## Options

### A. TypeScript with the fixes

- **Gain.** The numbers above.
- **Effort.** The nine prototypes add 475 lines and remove 76 in 10 files. Each
  fix is a small change plus its tests. Fixes 3, 4, 5, 8 and 9 are in shared
  code and cover all nine connectors. Fixes 1, 2, 6 and 7 are in the Claude Code
  connector.
- **Tests.** With every flag off the prototype branch passes the test suite.
  Fixes 1, 3, 4 and 5 pass it with their flags on. Fix 2 fails one test and
  fixes 6 to 9 fail six, and each failure names a case that the follow-up card
  has to handle.
  - Fix 2 fails "counts the images of a prompt that was queued while the agent
    worked" in `claude-code-load-session.test.ts`.
  - Fix 6 fails `load-file.integration.test.ts`, which expects one projection
    statement on the loader connection.
  - Fix 7 fails "an unusable rate is dropped rather than breaking the load" in
    `index-durability.integration.test.ts` and "keeps the winning title when
    the losing copy reloads" in `session-shadowing.integration.test.ts`.
  - Fix 8 fails `index-reload.integration.test.ts`, where a new revision moves
    subagent files into another session.
  - Fix 9 fails the same case with the main transcript older than the moved
    files, and "the file edits are still found" in
    `session-images.integration.test.ts`.
- **Distribution.** No change for npm, Homebrew, Nix or Windows.

### B. Native helper or module in Go or Rust

Two parts of our code were written in Go, Rust and Node for this comparison.

The first is the filter of fix 1: it copies the files of the screenshot session
and empties every long base64 value. All versions produce the same bytes.

| Filter over the 1.5 GB screenshot session | Time | CPU | Peak memory |
| --- | --- | --- | --- |
| Go, 98 lines | 1.41 to 1.48 s | 1.5 s | 36 MB |
| Rust, 51 lines | 1.43 to 1.45 s | 1.4 s | 14 to 16 MB |
| Node, check of every byte | 4.41 s | 5.8 s | 256 MB |
| Node, check as in fix 1 | 2.15 to 2.23 s | 3.4 s | 263 MB |
| Plain read of the files | 0.23 s | | |

| Page load of the screenshot session | Once | 4 at once |
| --- | --- | --- |
| Unchanged | 7.2 s | 28.7 s |
| Fix 1 in TypeScript | 1.5 s | 5.8 s |
| Go helper process per file | 2.3 s | 3.7 s |
| Rust helper process per file | 2.2 s | 3.6 s |

The second is JSON parsing, which is what remains for a text session: every
line of its 589 files is parsed into a generic value.

| Parse the 438 MB text session | Time | Peak memory |
| --- | --- | --- |
| Node, `JSON.parse` | 2.45 to 2.54 s | 113 MB |
| Rust, `serde_json::Value` | 2.75 to 3.14 s | 7 MB |
| Go, `encoding/json` | 6.54 to 7.01 s | 13 MB |

- **Gain.** No time for one load: the helper version takes 2.3 s and fix 1
  takes 1.5 s. The server used 1.1 s of CPU in those 2.3 s and waited for the
  helper the rest of the time. The helper saves CPU, 2.5 s against 3.6 s for one
  load, and four different loads at once are 2 s faster, because the helpers run
  on other cores. Fix 3 already makes equal loads cost one load. Generic JSON
  parsing is no faster in Rust and 2.7 times slower in Go's standard library.
  Nothing in a refresh would move to a helper: its cost is in DuckDB.
- **Not measured.** A module inside the Node process, and parsing into typed
  structures in Rust. The helper ran as one process per file.
- **Effort.** The helper is under 100 lines. The work is in the release: one
  binary for each of the eight platforms that DuckDB's bindings cover, built and
  published with every version.
- **npm.** A package per platform through `optionalDependencies`, as Biome and
  esbuild do. npm 12 blocks install scripts, so a download at install time is
  not an option. Publishing several packages is not atomic.
- **Homebrew.** The formula installs with `npm install` and ignores scripts.
  Its one-day release cooldown may hide platform packages published with a
  release.
- **Nix.** A second derivation with `buildGoModule` or `buildRustPackage`, with
  its own dependency hash.
- **Windows and macOS.** A new executable runs next to Node. The Go FAQ calls
  antivirus false positives on Go binaries common on Windows. An in-process
  module through napi-rs avoids the second process and needs the same eight
  packages. WebAssembly needs no platform packages and stops at 4 GB of memory.

### C. Full rewrite in Go or Rust

- **Gain.** Not measured, by plan. The profile bounds it. A refresh spends 97%
  of its CPU in DuckDB, which a rewrite keeps. A session load spends its time on
  bytes that fixes 1 and 2 no longer parse, and on JSON parsing, where Node is
  as fast as Rust's generic parser. What remains is memory: Node needs 110 to
  260 MB where the Go and Rust programs need 7 to 36 MB.
- **Effort.** 30,600 lines of server code in 204 files, of which 11,100 are the
  nine connectors, and 42,200 lines of tests in 149 files. The tests call the
  TypeScript modules directly, so they are rewritten too. The web UI and the
  shared types stay, and the types need a second definition.
- **DuckDB.** Both clients are maintained by the DuckDB team. The Go client
  needs cgo, and its README lists no prebuilt library for musl or for Windows
  on arm64. The Rust client compiles DuckDB from source when bundled. Neither
  links the `fts` extension, so it is downloaded at run time as today. Whether
  it loads on every platform was not verified.
- **npm.** The package becomes a launcher plus one binary package per platform.
- **Homebrew.** The formula builds from source with Go or Rust.
- **Nix.** `buildGoModule` or `buildRustPackage` replaces `buildNpmPackage`.
- **Windows.** Go needs a MinGW toolchain for cgo. The bundled Rust build can
  exceed the 260 character path limit of MSVC. The rule for files dated before
  1970 stays, because the fault is in DuckDB 1.5.3.

Intel Macs lose support in every option: DuckDB 2.1 stops supporting
`osx_amd64`, and Homebrew stops running on Intel in or after September 2027.

## Follow-up cards

1. Session route: share a running load, limit parallel loads and stop a load
   whose clients have left. This is the crash fix. Fixes 3 and 4.
2. Claude Code reader: cut image data and skip unused records before parsing.
   Fixes 1 and 2.
3. Session route: stream the answer. Fix 5.
4. Session page: load a subagent's thread when it is opened, and after a change
   load what changed instead of the whole session.
5. Refresh: update only the changed sessions. Fix 8.
6. Refresh: read only the added lines of a Claude Code transcript, and read a
   new file once. Fixes 7 and 6.
7. Refresh: skip the file edits step when no edit call arrived. Fix 9.
8. Search index: decide how stale ranked search may be. After cards 5 to 7
   the rebuild is 14.6 s of the 17.4 s of CPU that an active session costs a
   minute. A second DuckDB connection for reads belongs to the same card: it
   ends the waits of up to 5 s behind the rebuild.
9. Profile real passes of the daemon: log the phases of a pass, and find out
   why its index file grows to five times the size of a fresh one.
10. The other eight connectors read a transcript whole and synchronously in
    their normalizers. A file larger than Node's longest string cannot be read
    that way. Not measured: this machine has no large transcript of those
    agents.

## Files affected

- `packages/server/perf/{fixtures,scenarios,run}.ts`: the two scenarios, the
  screenshot session fixture and the `--corpus` mode.
- `packages/server/perf/{refresh,session-load,session-server,sql-timing,corpus}.ts`:
  new.
- `docs/plans/0145-oom-refresh-cpu-and-rewrite.md` and its row in the index.

Nothing under `packages/server/src` changes. The prototypes, the research
scripts and the Go, Rust and Node programs are on `perf/cla-70-prototypes`.

## Testing

- `npm run bench` at scale 1 prints the new metrics
  `growing_session_refresh.*` and `parallel_session_load.*`. They are reported
  and not gated.
- Real data: `tsx packages/server/perf/run.ts --corpus <dir>` with
  `--grow-file`, `--session`, `--parallel`, `--heap-mb` and `--load-query`.
  `<dir>/projects` holds the transcripts and `<dir>/home` the state directory.

## Risks / open questions

- **The daemon is slower than the benchmark.** The daemon on this machine
  logged 971 refreshes in 51 hours. A refresh of one file had a median of 3.0 s
  and a 90th percentile of 14.5 s, and 18% of all refreshes took over 30 s. The
  benchmark gives 1.5 s for a typical transcript, 6.2 s when the search index is
  rebuilt in the same pass and 11.1 s for the 749 MB transcript. The median fits
  and the slow fifth does not. The machine ran other agents and these
  measurements in those hours. The daemon's index file has 1.0 GB against 204 MB
  for a fresh index, and the clone's index grew from 204 MB to 405 MB during the
  replays. Whether a grown index slows a refresh could not be separated from the
  other load. Follow-up card 9. Answered in
  [0152](./0152-daemon-refresh-profile.md), which also corrects the 18%.
- **The equality check covers appended lines.** Files that move between
  sessions, shadowed copies and reloads take other paths, and several of the
  failing tests are in those. Fix 8 falls back to the full path for removed
  files, failed files, relinks and reloads. How often real passes take that
  fallback, with mirror machines for example, was not measured.
- **One machine, one agent.** Every real-data number is from one Intel laptop
  and from Claude Code transcripts.
- **Warm file cache.** A cold disk adds read time to every number.
- **The synthetic 4.8 GB session is nearly all screenshots.** The text session
  shows that text costs more memory per byte.
- **Native options.** Not verified: whether `fts` loads from the Go and Rust
  clients on every platform, whether npm-installed binaries get the macOS
  quarantine flag, and what npm does when a release cooldown hides an optional
  package.

## Sources

Read on 2026-12-29. Nothing in this list was built or run here.

- DuckDB platforms and extensions: https://registry.npmjs.org/@duckdb/node-bindings,
  https://duckdb.org/docs/2.0/extensions/extension_distribution.html
- npm 12 and install scripts: https://blog.github.com/changelog/2026-06-09-upcoming-breaking-changes-for-npm-v12/
- Platform packages: https://github.com/biomejs/biome/blob/main/packages/@biomejs/biome/bin/biome,
  https://github.com/evanw/esbuild/blob/HEAD/lib/npm/node-install.ts,
  https://github.com/napi-rs/website/blob/main/content/docs/deep-dive/release.en.mdx
- Homebrew: https://github.com/Homebrew/brew/blob/HEAD/Library/Homebrew/language/node.rb,
  https://docs.brew.sh/Support-Tiers
- Nix: https://github.com/NixOS/nixpkgs/blob/nixos-unstable/doc/languages-frameworks/go.section.md,
  https://github.com/NixOS/nixpkgs/blob/nixos-unstable/doc/languages-frameworks/rust.section.md
- Go client: https://github.com/duckdb/duckdb-go, https://github.com/duckdb/duckdb-go-bindings
- Rust client: https://github.com/duckdb/duckdb-rs/blob/v1.20001.0/README.md
- Go binaries and antivirus: https://go.dev/doc/faq
- WebAssembly memory: https://v8.dev/blog/4gb-wasm-memory
