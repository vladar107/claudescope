# 0118 — FreeHand connector

- **Status:** done
- **Date:** 2026-12-08
- **PR:** <https://github.com/vladar107/claudescope/pull/171>

## Context

[FreeHand](https://github.com/microsoft/FreeHand) (`freehand`, PyPI
`freehand-ai`) is a terminal coding agent with one tool (`bash`). Kaneo
CLA-35 asks for Claudescope to read its sessions.

A session is a directory, `~/.freehand/sessions/<YYYYMMDD-HHMMSS-hex6>/`
(`$FREEHAND_HOME` moves the home):

- `session.json`: `id`, `cwd`, `project`, `created`, `interactive`, and `title`
  for interactive sessions.
- `log/journal.jsonl`: the append-only record of everything that happened,
  including what the model later cut from its context. FreeHand's own export
  and resume replay rebuild a conversation from it (`freehand/export.py`).
  Kinds: `user` (`text`, `images`, `queued`, `context_only`), `reasoning`
  (plaintext summary), `model_call` (one API request: `model`,
  `input_tokens` including cached and cache-write tokens, `cached_tokens`,
  `cache_write_tokens`, `output_tokens`, optional `purpose: "compaction"`),
  `assistant` (`text`), `tool_call` (`tool`, `args` JSON string),
  `tool_result` (`exit_code`, `killed`, `output` = path of the full output
  file), `tool_error`, `transcript_edit`, `compaction`, `interrupt`, `rewind`,
  `finish`, `turn_end`, and bookkeeping kinds.
- `log/outputs/t<turn>_c<k>.txt`: a bash call's full output, starting with a
  `$ <command>` line.
- `transcript.json`: the model's editable context. Lossy (the model compacts
  it by rewriting the file), so it is not the source.
- `task.md`: the first message of a headless (`freehand -p`) run. The journal
  of a headless run has no `user` record for it.
- `images/NNNN.<ext>`: attached images in send order; each `user` record says
  how many it carried.

The first user message starts with a `<context>…</context>` block (environment
and AGENTS.md) that FreeHand itself strips for display.

## Goal

FreeHand sessions appear in Claudescope like any other agent's: browse,
transcript, search, tokens and cost, context and compactions, tool errors,
live state, and resume.

## Decisions

- **The journal is the source, not `transcript.json`.** The transcript is the
  model's context after its own edits; the journal is the full history.
- **One assistant row per `model_call`.** Reasoning records arrive before
  their `model_call`, the reply text and tool calls after it. Each call's
  usage lands on its own row, so usage is per response and prompt-sized
  (context size is real). `input_tokens` includes cached and cache-write
  tokens for every FreeHand provider, so the normalizer subtracts both (clamped
  at 0, as FreeHand does) to keep Claude semantics. An `assistant` record
  arriving after the step already has text or a tool call is the partial reply
  the UI keeps on an interrupt, which has no `model_call` of its own: it opens
  a usage-less row instead of merging into the previous call.
- **A compaction summary call is billed, never the context.** A
  `model_call` with `purpose: "compaction"` becomes a usage-only sidechain row,
  so it counts toward cost but never toward `context_tokens` or the thread.
- **Forks count each call once.** A fork copies the parent's journal, not its
  `log/outputs`. Every `model_call` row carries a `message_id` built from the
  record (`ts` + `request`), and rows built from copied records carry
  `forked_from_session_id`, so the existing usage election and fork filters
  apply. A fork is recognized by a journal that opens with records older than
  the session; its parent is the earlier sibling sharing the longest run of
  leading lines. The canonical projection gains an opt-in `dedup` flag for the
  two columns.
- **Tool calls pair by order, as FreeHand's export does.** Calls run
  sequentially; a `tool_result` closes the pending call of the same tool. The
  call id is synthesized. `bash` maps to canonical `Bash`. A result is an
  error when the command exited non-zero, was killed, or a `tool_error` was
  journaled (Codex treats exit codes the same way), so the tool-error signal
  is real. Calls FreeHand refused before running (invalid arguments, unknown
  tool, a hook block) journal no result and get none, and the error note says
  they are not counted. A call the person interrupted gets a plain
  `[interrupted …]` result, not an error.
- **Tool output is read by its recorded session id and file name** under the
  sessions dir this session lives in, never from the absolute path the
  journal recorded. A fork's copied record so reads its parent's output, a
  moved home still resolves, and no read leaves a session's outputs dir.
  Output is capped (middle-truncated, like FreeHand's own 40 000-character
  limit) so a huge log can't bloat a response.
- **Compactions:** a `compaction` record (FreeHand's opt-in rolling summary)
  counts as `auto`; `compaction_failed` does not. A `transcript_edit` made
  `between turns` (the person's `/context` edit) that shrank the context counts
  as `manual`. The model's mid-turn edits do not count: its prompt tells it to
  trim its context routinely, so counting them would inflate the figure.
- **No subagent linkage.** FreeHand has no subagent tool by design; a session
  that delegates runs `freehand -p` through bash, and the child session
  records no parent. Like Junie, children list as their own sessions.
- **Rewinds are not applied.** The thread keeps every journaled turn, so cost
  stays correct; FreeHand's export hides rewound turns, Claudescope does not.
- **Title:** `session.json.title`; else the first user message. The
  normalizer strips the leading `<context>` block from every message (as
  FreeHand's export does), so titles and search never see it.
- **How a run ended shows.** A `finish` or `turn_end` summary is dropped only
  when it repeats the last reply; a stop or an error summary shows.
- **Skills:** FreeHand loads a skill by reading its `SKILL.md` with bash, which
  `skillNamesCsv` already recognizes, so it is classified with a read note;
  `skills()` lists `~/.freehand/skills`.
- **Interrupts:** the `interrupt` record is not counted as an interrupt
  (`INTERRUPT_SIGNAL` stays Claude Code's text marker); it only closes a
  running call.
- **Out of scope (follow-ups):** sync between machines (`NO_SYNC_SUPPORT`; a
  fork's copied output lives in the parent's dir), MCP servers, hooks and
  memory inventories, the interrupt count, legacy `apply_patch` calls (pass
  through raw).

## Approach

1. `settings.ts`: `freehandSessionsDir` (`FREEHAND_SESSIONS_DIR`, default
   `$FREEHAND_HOME/sessions` or `~/.freehand/sessions`).
2. `connectors/freehand/normalize.ts`: parse a session dir into events and
   canonical rows; `freehand.ts`: discover, prepare, project, load, resume.
3. Register it; classify it in every `agent-capabilities.ts` signal.
4. Web: badge label, chip and chart colors.
5. Point every test's FreeHand dir at an empty temp dir, next to Grok's.
6. Integration test for the format's hard edges; docs.

## Files affected

- `packages/server/src/connectors/freehand/` — new connector.
- `packages/server/src/connectors/registry.ts`, `settings.ts`,
  `data/agent-capabilities.ts` — registration and classification.
- `packages/web/src/components/AgentBadge.tsx`,
  `pages/analytics/chart-common.tsx`, `pages/browse/browse.css` — agent chip.
- `packages/server/test/*` — isolate the new source; new
  `freehand.integration.test.ts`.
- `README.md`, `CLAUDE.md`, `docs/agents.md`, `docs/configuration.md` — the
  new source.

## Testing

`npm test`, `npm run typecheck`, the signal rule tests (each now has a
FreeHand fixture), and `freehand.integration.test.ts`. Each of the fork dedup,
fork output lookup, partial-reply row, compaction count and usage-only
compaction call was reverted once to confirm its test fails. A read-only parse
of the three real sessions on this machine matched FreeHand's own `meta.json`
totals (input, cached, output tokens and tool calls) exactly.

## Risks / open questions

- The journal format has no version field and FreeHand is alpha; the parser
  skips unknown kinds and tolerates missing fields.
- Rewound turns stay visible in the thread.
- A model call that returned nothing (FreeHand retries it) shows as an empty
  assistant row with its usage.
- Fork marks are computed at index time from the sibling dirs. If the parent
  is trashed later, the fork keeps its marks until it changes, so its copied
  rows stay out of per-row counts (cost re-elects correctly). This matches
  the Claude Code behaviour for a deleted original.
- The parent is looked up among siblings whose dir name sorts earlier. A fork
  made after the clock moved back (DST) finds no parent; its copied tool calls
  are then counted in both sessions. Cost is unaffected: `message_id` alone
  dedups usage.
