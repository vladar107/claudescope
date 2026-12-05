# 0108 — Improve Antigravity CLI support (tool results, subagents, compactions, images, edits, tokens)

- **Status:** done <!-- proposed | in-progress | done | superseded | abandoned -->
- **Date:** 2026-12-05
- **PR:** [#162](https://github.com/vladar107/claudescope/pull/162)

## Context

The connector from [0031](./0031-antigravity-connector.md) was built against the
desktop app's transcript shape. Current `agy` CLI transcripts
(`~/.gemini/antigravity-cli/brain/<conv-id>/.system_generated/logs/transcript_full.jsonl`)
have drifted. Verified on three local CLI conversations (one parent, two
parallel subagents; structure only, no content copied):

1. **Uploaded images don't resolve.** Images live in
   `brain/<conv-id>/.user_uploaded/uploaded_media_*.{png,jpg}`, and `USER_INPUT`
   now carries `media: [{ mime_type, uri }]` (absolute `uri`) besides the
   `<ADDITIONAL_METADATA>` bullet list. `resolveImage` / `uploadedImagePaths`
   (`normalize.ts`) ignore `media` and collapse every path to
   `<convDir>/<basename>`, dropping `.user_uploaded/`. Some listed files are
   absent on disk.
2. **Compactions are hidden.** `/compact` writes a `CHECKPOINT` record
   (`source: SYSTEM`) whose `content` starts with `# Resuming from a compaction`
   and wraps the summary in `<summary>…</summary>`, with `input_tokens`,
   `cache_read_tokens`, `output_tokens` (observed: input 3,213, cache read
   92,317 — cache reads are not a subset of input, unlike Grok). `normalize.ts`
   skips every `CHECKPOINT`; `toCanonicalRows` emits no `compactionRow`;
   `auxProjections` returns `{}`; `COMPACTION_SIGNAL` excludes `antigravity`.
   The legacy desktop `{{ CHECKPOINT 0 }} earlier turns truncated…` scaffolding
   must stay dropped.
3. **Tool results arrive as `GENERIC` records, paired by position.** A
   `PLANNER_RESPONSE` with N `tool_calls` is followed by N `GENERIC` records
   (`source: MODEL`) in call order (`status: RUNNING` for a call sent to the
   background; a failed call carries an `error` field). The connector only
   pairs the desktop's typed `VIEW_FILE`/`CODE_ACTION`/`LIST_DIRECTORY`
   records, so every CLI call renders unanswered and every result renders as
   loose assistant text. *(Not in the draft; found while verifying item 4 —
   the subagent spawn result is one of these records.)*
4. **Subagents don't attach.** `invoke_subagent` now has **flat**
   `args: { Prompt, Role, TypeName }` (no `Subagents[]`). `buildSubagentMap`
   and `toolUseBlocks` read only `args.Subagents`, so the child is never
   re-keyed (it lists as its own top-level session) **and the spawning call
   vanishes from the parent thread** (`toolUseBlocks` returns `[]`). The
   spawn's `GENERIC` result is
   `Created the following subagent:\n{ "conversationId": "<child>", … }`,
   written immediately. Completion `SYSTEM_MESSAGE sender=<child>` records
   arrive in **completion** order, which differed from spawn order for the
   local parallel pair, so the current prompt/id zip mispairs them. The
   child's own `step_index: 0` record is a `SYSTEM_MESSAGE` with
   `sender=<parent-conv-id>` and `content=<Prompt>`.
5. **System notices render as human turns.** `SYSTEM_MESSAGE` records
   (`sender=<conv>/task-N` background task finished/canceled, `sender=<child>`
   subagent result) are stripped and emitted as plain user text: blue USER
   cards, and eligible as fallback titles.
6. **CLI tool names are not mapped.** The CLI uses `read_file {Path,…}`,
   `write_file {Path, Content, Overwrite}`, `edit_file {Path, Target,
   Replacement}` or `{Path, Edits: [{Target, Replacement}]}`, `run_command {CommandLine,…}` (already `Bash` via the regex),
   plus `manage_task`, `send_message`, `update_steps`. Only the desktop names
   (`view_file`, `write_to_file`) map to canonical `Read`/`Write`, so the
   Files-changed tab is empty for CLI sessions (Chunk D).

7. **Token usage is recorded but dropped.** Every CLI `PLANNER_RESPONSE`
   carries `model` (an id, e.g. `gemini-4-hydrogen-high`), `input_tokens`,
   `cache_read_tokens` and `output_tokens`, one model call per record. Local
   check: 76 responses, input 872,924, cache read 7,201,511, output 83,444;
   input + cache read grows turn by turn (18.8k → 20.3k → 27.9k …), so a row
   is one prompt's size. The connector stamps zero usage on every row and
   declares Antigravity `usage: 'none'`, so tokens, cost and context read
   n/a. **Added to scope by the user after implementation review**
   (Chunk E).

Out of scope (follow-up): `GENERIC.error` as a tool-error signal: no chunk
emits `is_error`, so `TOOL_ERROR_SIGNAL` and `connector-error-signal.test.ts`
stay untouched; the error text still renders as result content.

## Goal

Real `agy` CLI sessions render uploaded images, show compaction dividers and
counts, report per-response token usage, cost estimate and context size,
pair tool calls with their results, nest every `invoke_subagent` run
under its exact spawning call (parallel, in-progress and nested runs
included), and collapse system notices — with legacy desktop fixtures and
mirror-synced copies unchanged.

## Decisions

- **Image paths keep their `brain/<conv-id>/` relative path.** One helper turns
  a listed path (bullet or `media[].uri`, POSIX or Windows, any `$HOME`) into
  candidates under the local `convDir`: if the path contains
  `brain/<this conv-id>/`, the remainder (e.g. `.user_uploaded/x.png`, or flat
  `x.png`); otherwise `.user_uploaded/<basename>` then `<basename>`. Segments
  `..`/empty are rejected. Bullets and `media` are merged and deduped by
  candidate. Reading stays `resolveImageWithin(convDir, …)`; a missing file is
  a silent skip. `sync.companions` checks `isFileWithin(convDir, p)` — with
  `dirname(p)`, a symlinked `.user_uploaded/` pointing outside would pass,
  because both sides realpath outside.
- **A real `CHECKPOINT` becomes a `compact_boundary` system event** (pi pattern,
  `pi/normalize.ts`): it is a compaction iff its content starts with
  `# Resuming from a compaction` (the `{{ CHECKPOINT … }}` scaffolding and an
  empty `CHECKPOINT` stay dropped). `prevUuid` is not advanced. `summary` = the
  `<summary>` body, else the whole content. `preTokens` = `input_tokens +
  cache_read_tokens` when > 0 — the prompt size at compaction time, additive
  per the observed record (Context item 2); it feeds only the divider and the
  `compactions` row, never cost. `toCanonicalRows` emits `compactionRow` with
  the transcript's own `is_sidechain`; `auxProjections` returns
  `{ compactions: compactionsProjectionSql(...) }`; `antigravity` joins
  `COMPACTION_SIGNAL` (doc comment updated). `PROMPT_SIZED_USAGE` is
  untouched, so context stays unreported. No test pins `COMPACTION_SIGNAL`
  (searched `packages/server/test` for `hasCompactionSignal` /
  `connectorsWithCompactionSignal`).
- **Tool ids are derived, not counted.** A call gets
  `${convId}-s${stepIndex}-c${callIndex}`, or `${convId}-p${filePos}-c${callIndex}`
  when `step_index` is missing (distinct prefix, so no collision with a real
  step); legacy `Subagents[k]` appends `-${k}`; orphan synthesized calls keep a
  separate `-orphan-N` namespace. A repeated `step_index` (not observed) is
  disambiguated by file position (`-s${step}.${filePos}`). The context scan
  (`buildSubagentMap`) and `parseAntigravitySession` share the helper, so the
  scan knows the exact `Task` id without replaying the parse.
- **`GENERIC` records pair by position within one response.** Each
  `PLANNER_RESPONSE` **resets** the open queue and fills it with its calls that
  expect no typed record; each following `GENERIC` answers the head. A
  `USER_INPUT` also clears it (as the typed queues are today). A `GENERIC` with
  no open call keeps today's rendering (assistant text block), so the legacy
  `send_message` → `Message sent to …` fixture pairs and the rest is unchanged.
  Typed records keep their kind queues.
- **Subagent linkage, in precedence order:**
  1. The spawn's paired `GENERIC` result — accepted only when the paired call
     is `invoke_subagent` and the result starts with
     `Created the following subagent` — gives `conversationId` → exact
     `toolUseId`.
  2. The legacy `SYSTEM_MESSAGE sender=` / `Conversation ID:` zip — only in a
     conversation whose spawns all use the legacy `Subagents[]` shape and that
     has no spawn-result record (desktop format). Never in completion order
     for CLI conversations.
  3. The child's `step_index: 0` `SYSTEM_MESSAGE sender=<uuid>` (a bare conv
     id, never `…/task-N`) links child → parent with the `content=` prompt,
     but only when that parent's transcript exists in the same root. The
     prompt is matched exactly against the parent's spawns that (1) has not
     claimed, in spawn order; a match supplies that `Task`'s `toolUseId` and
     `subagent_type` (identical-prompt twins take one call each). Without a
     match the link carries no `toolUseId` and the assembler matches by
     description. *(Revised during implementation: description-only matching
     swapped children whose prompts share a first line.)*
  `invoke_subagent` args are normalized by one helper (`Subagents[]` and flat).
  `SubagentLink` gains `toolUseId?`; `loadSession` passes `toolUseId`,
  `prompt` and (as today) `parentAgentId` into `SubagentSource`.
  `rootConvId`'s cycle guard covers (3). Linkage stays per appDataDir root, so
  a mirrored parent/child link within their mirror root only.
- **System notices reuse the `<task-notification>` wrapper.** A
  `SYSTEM_MESSAGE` that is not a child's step-0 prompt is emitted as
  `<task-notification>…</task-notification>` user text. The UI already
  collapses that tag (`SYSTEM_TURN_TAGS`; `SystemTurn` renders any body
  verbatim), `isSyntheticTurn` already skips it as a title, FTS still indexes
  it, and live-state treats it as a turn the model answers (`working`). No
  change to `live-state.ts`, `agent-capabilities.ts` message signals, or the
  web: `agy` answers these notices (the local transcript shows a
  `PLANNER_RESPONSE` right after a cancel notice), and `interAgentSignals` is
  read only for `mid-run` agents, while Antigravity is `spawn-result`.
  Accepted: a notice that is the last record of an abandoned session reads
  `working` until the recency window expires, as Claude Code's does. The
  child's step-0 prompt stays plain user text.
- **Per-response usage from `PLANNER_RESPONSE`.** Each response's assistant
  row carries `input_tokens`, `cache_read_input_tokens` and `output_tokens`
  from the record (through `num()`, so a malformed value reads 0); cache
  write stays 0 (not recorded). Cache read is additive, not a subset of input
  (observed cache read > input on nearly every row). The row's `model` is the
  record's `model` id when present, else the `<USER_SETTINGS_CHANGE>` display
  name as today; the last seen record id is also stamped on later
  non-response assistant rows, so a session reports one model. A response
  with non-zero usage always emits its row, even when it has no text,
  thinking or tool block (usage is never carried to another row — that would
  break prompt-sized context). Every other assistant row (orphan results,
  unpaired `GENERIC` text) keeps zero usage, and `message_id` stays NULL, so
  each row counts once (`usage_canonical = message_id IS NULL`). Capabilities: `USAGE_GRANULARITY.antigravity` becomes
  `per-response` and `antigravity` joins `PROMPT_SIZED_USAGE` (one record =
  one call), so context = the last main-thread response with usage (the
  existing query skips zero-usage rows). Cost goes through the normal
  pricing chain: `gemini-4-hydrogen-high` has no LiteLLM rate, so it gets the
  `gemini` family rate — an estimate, like any unpriced model. Desktop
  transcripts without these fields index with zero tokens (not
  distinguishable per row; accepted, see Risks).
- **Bump `SCHEMA_VERSION` once (29 → 30).** The indexer skips files whose
  mtime/size are unchanged, so without a bump already-indexed Antigravity
  sessions keep their old rows (children stay top-level, no compaction rows,
  no tokens).
  A bump rebuilds the index, and `loadFile` calls `prepare()` on every load,
  so the normalize cache is rewritten — no stale NDJSON survives. Precedent:
  v9 (subagent re-keying) and v23 (skill names). Required, not scope creep.
- **No consult.** Each fork had one approach the evidence settled (positional
  pairing, exact id from the spawn result, the existing wrapper); the open
  fork is scope (Chunk D), which is the user's call.

## Approach

Every chunk edits `normalize.ts` and `antigravity.integration.test.ts`, so the
waves are sequential (file contention, not logical dependency — B does not
need A). Each chunk lands its own tests. A between-wave `/review` (Opus) runs
after every wave but the last; the final two-advisor review covers the whole
change. Tiers from Jev `plan-tier` (descriptions only, no code).

### Chunk A — Images & sync companion containment (Wave 1)

Candidate helper, `media[]` merge + dedup, `.user_uploaded/` support in
`resolveImage` and `uploadedImagePaths`, `sync.companions` containment against
`convDir`. Use `resolveImageWithin` / `isFileWithin` as-is.

- **Files:** `connectors/antigravity/normalize.ts` (images section + the
  `USER_INPUT` branch), `connectors/antigravity/antigravity.ts` (`sync`),
  `test/antigravity.integration.test.ts`, `test/connector-sync-files.test.ts`.
- **Tier:** complex — Jev `complex` 0.92 (draft said simple).
- **Acceptance:**
  - A `USER_INPUT` with both a bullet and a `media[]` entry for the same
    `.user_uploaded/` file yields exactly one base64 `ImageBlock`.
  - A `media[].uri` / bullet under another machine's `$HOME`, and a
    Windows-style path, resolve under the local `convDir`.
  - A listed image missing on disk yields no block and no error; the turn's
    text still renders.
  - Legacy flat `<convDir>/uploaded_media_*.png` still renders (existing test
    unchanged).
  - A symlinked file in `.user_uploaded/` and a symlinked `.user_uploaded/` dir
    pointing outside `convDir` are refused by both `resolveImage` and
    `sync.companions`; a `..` segment yields no candidate.
  - `connector-sync-files.test.ts` lists a `.user_uploaded/` companion.

### Chunk B — Compactions from `CHECKPOINT` (Wave 2)

- **Files:** `normalize.ts` (`CHECKPOINT` branch, event union,
  `toCanonicalRows`), `antigravity.ts` (`auxProjections`),
  `data/agent-capabilities.ts` (`COMPACTION_SIGNAL` + doc comment),
  `test/antigravity.integration.test.ts`.
- **Tier:** simple — Jev `simple` 0.97 (draft said complex). Pattern:
  `pi/normalize.ts` compaction branch and its `toCanonicalRows`.
- **Acceptance:**
  - A fixture with one real compaction `CHECKPOINT` → session meta
    `compactionCount: 1`; the thread has a `compact_boundary` with the
    `<summary>` body and `preTokens = input + cache_read`.
  - The `{{ CHECKPOINT 0 }}` fixture still produces no boundary and no count.
  - A compaction in a subagent transcript yields a row with
    `is_sidechain = true` and is not counted for the session.
  - Session meta still omits context size for Antigravity.

### Chunk C1 — Tool ids, `GENERIC` pairing, system notices (Wave 3)

- **Files:** `normalize.ts` (tool-id helper, `PLANNER_RESPONSE`/`GENERIC`
  branches, `SYSTEM_MESSAGE` branch), `test/antigravity.integration.test.ts`.
- **Tier:** complex — Jev `complex` 0.96.
- **Acceptance:**
  - CLI calls render as `tool` blocks whose `result` is the paired `GENERIC`
    content.
  - A response with three calls but two results leaves the third open and the
    next response's results pair with that response's calls (nothing shifts).
  - A response mixing a typed-result call (`view_file` → `VIEW_FILE`) and a
    `GENERIC`-result call pairs both correctly.
  - A `GENERIC` with no open call still renders as an assistant text block.
  - Tool ids are unique per file, including a fixture record with no
    `step_index`.
  - Task-finished / task-canceled / subagent-result notices render as user
    turns starting with `<task-notification>` (collapsed "Task notification"),
    are never the fallback title, and stay full-text searchable (the existing
    `Projects found: 3.` test passes).

### Chunk C2 — `invoke_subagent` shapes and linkage (Wave 4)

- **Files:** `normalize.ts` (args helper, `toolUseBlocks`, `buildSubagentMap`,
  `SubagentLink`, `subagentMetaFor`), `antigravity.ts` (`loadSession`),
  `test/antigravity.integration.test.ts`,
  `test/connector-subagent-signal.test.ts` (flat-args case).
- **Tier:** complex — Jev `complex` 1.0.
- **Depends on:** C1 (paired results and shared ids).
- **Acceptance:**
  - Parent spawns two subagents in one response (flat args); spawn results name
    them; completion notices arrive in **reverse** order → each run nests under
    its own `Task` (asserted by `toolUseId`) with the right `subagent_type`.
  - A spawned run with no completion notice (in progress) attaches.
  - A flat-args grandchild nests under its parent run (`parentAgentId` and
    `toolUseId` asserted) and not on the main thread.
  - A child whose parent lacks the spawn result attaches via its step-0
    `sender=` by exact prompt (`toolUseId` and `subagent_type` asserted, also
    for prompts sharing a first line); identical-prompt twins take one
    `Task` each, and a run already linked by its spawn result keeps its call.
  - A step-0 `sender=` naming a conversation absent from the same root does
    not re-key the child.
  - A child whose parent transcript is absent stays a top-level session
    (every linkage rule needs the parent in the same root).
  - The existing legacy (`Subagents[]`) and grandchild tests pass unchanged.
  - `connector-subagent-signal.test.ts` counts a flat-args spawn's
    `subagent_names`.

### Chunk D — Map CLI tool names to canonical tools (Wave 5)

Approved in scope. `read_file` → `Read {file_path}`; `write_file` →
`Write {file_path, content}`; `edit_file` → `Edit {file_path, old_string,
new_string}` for the single form `{Path, Target, Replacement}`, or
`MultiEdit {file_path, edits: [{old_string, new_string}]}` for the batch form
`{Path, Edits: [{Target, Replacement}]}` (the canonical shapes
`shared/src/changeset.ts` reads). `write_file`/`edit_file` map only when the
call's paired result exists, is `DONE`, and has no `error` field, and its
response received a result for every positional call (a short response
makes positions ambiguous; added after the final review) — otherwise the raw
name passes through (Copilot's success-only rule, Codex's
unconfirmed-patch demotion).

- **Files:** `normalize.ts` (`toolUseBlocks` + post-pair demotion),
  `test/antigravity.integration.test.ts`.
- **Tier:** complex — Jev `complex` at 0.44 (below threshold); decided
  complex because the demotion is edge-case work.
- **Depends on:** C1 only.
- **Acceptance:** a CLI `write_file` + single `edit_file` + batch `edit_file`
  session lists all three files in Files changed with the right line counts;
  an `edit_file` whose result carries `error`, is `RUNNING`, or is unanswered
  is not listed and renders under its raw name.

### Chunk E — Per-response token usage (Wave 6)

- **Files:** `normalize.ts` (`AntigravityRecord.model`/`output_tokens`,
  the `PLANNER_RESPONSE` usage and model, `toCanonicalRows` token columns),
  `data/agent-capabilities.ts` (`USAGE_GRANULARITY`, `PROMPT_SIZED_USAGE`,
  `USAGE_AVAILABILITY_NOTES`, doc comments),
  `web/src/pages/analytics/AgentComparisonTable.tsx` (doc comment only),
  `docs/agents.md`, `docs/usage.md`, tests
  (`antigravity.integration.test.ts`, `agent-comparison.integration.test.ts`,
  any other test pinning Antigravity's `none` granularity or zero cost).
- **Tier:** complex — Jev `complex` at 0.67 (below threshold); decided
  complex because it flips declared capabilities that fitness tests and
  analytics routes read.
- **Depends on:** D (same file).
- **Acceptance:**
  - A fixture response with `input_tokens: 1000, cache_read_tokens: 5000,
    output_tokens: 200, model: 'gemini-x-test'` → session meta input/output/
    cache-read totals match the sum over responses, cost > 0 via the
    `gemini` family, and `contextTokens` = the last main-thread response's
    input + cache read.
  - Cost equals the fixture's tokens × the `gemini` family rates exactly
    (cache read at `cacheRead`); cache write is 0.
  - Subagent responses count in the subagent run's tokens (run total = sum of
    its rows) and in the session totals (as for Claude Code), not in context.
  - A response with usage but no text/thinking/tool block still records its
    tokens; a session whose responses carry one record model id reports that
    single model.
  - A token-less session's context is absent, not 0; the context-window
    percent for an unknown id is absent or from the `gemini` family
    `contextWindow`, never a wrong figure.
  - Live: `routes/live.ts` / `data/live-snapshot.ts` report tokens, cost and
    context for a live Antigravity session. Checked: both read
    `usageGranularity` / `hasPromptSizedUsage` and need no change;
    `live.integration.test.ts` covers cost minutes for Antigravity.
  - Two usage-bearing responses sharing one `created_at` second pick the later
    one as context (uuids are zero-padded so the `uuid DESC` tie-break is
    numeric; real `created_at` has whole-second resolution).
  - A string or negative token value reads 0; a record without token fields
    (legacy desktop fixture) still indexes, with zero usage.
  - `/api/analytics/agents` reports Antigravity `usageGranularity:
    'per-response'` with real token/cost figures; the `none` assertions in
    `agent-comparison.integration.test.ts` (and any other test pinning
    Antigravity's `none`) are replaced, not deleted silently (if no connector
    stays `none`, say so in the test). The availability note says tokens are
    recorded by the CLI only, and that the compaction call is not counted.
  - Live/usage capability tests and `connector-*` fitness tests pass.

### Final step — schema bump and docs (orchestrator, after the last wave)

- `db/schema.ts`: `SCHEMA_VERSION` 29 → 30 with a `// v30:` line naming the
  Antigravity re-normalization. Rebase-check first: in-flight branches (0102
  sync, 0107) may bump it too; take the next free number.
- `CLAUDE.md`: minimal edits to the Antigravity gotcha (CLI results are
  positional `GENERIC` records; linkage via the spawn result; per-response
  usage), the compaction-marker list (Antigravity's `CHECKPOINT`), and the
  prompt-sized agents list.
- **Acceptance:** the existing stale-schema rebuild path covers the bump
  (`duckdb-open.test.ts`); `/verify` on a sandbox seeded with a v29 index and a
  flat-args parent/child confirms the child re-keys under its parent after
  restart.

## Files affected

- `packages/server/src/connectors/antigravity/normalize.ts` — A, B, C1, C2, D, E.
- `packages/server/src/connectors/antigravity/antigravity.ts` — `sync` (A),
  `auxProjections` (B), `loadSession` (C2).
- `packages/server/src/data/agent-capabilities.ts` — `COMPACTION_SIGNAL` (B);
  usage granularity, prompt-sized usage, availability note (E).
- `packages/server/test/agent-comparison.integration.test.ts` — E.
- `packages/web/src/pages/analytics/AgentComparisonTable.tsx` (comment),
  `docs/agents.md`, `docs/usage.md` — E.
- `packages/server/src/db/schema.ts` — `SCHEMA_VERSION` (final step).
- `CLAUDE.md` — Antigravity and compaction gotchas (final step).
- `packages/server/test/antigravity.integration.test.ts` — every chunk.
- `packages/server/test/connector-sync-files.test.ts` — A.
- `packages/server/test/connector-subagent-signal.test.ts` — C2.
- Not touched: `data/live-state.ts`, `data/parser.ts`; the web package only
  for one doc comment.

## Testing

- Per chunk: `npm test -- antigravity connector-sync-files
  connector-subagent-signal compactions` plus `npm run typecheck`.
- After the last wave: `npm run typecheck`, `npm test` (full, including
  `architecture-rules`, `connector-error-signal`, `connector-live-signal`,
  `compactions.integration`, `live-state`), `npm run build`, then `/verify`.
- Fixtures are synthetic (UUID-shaped ids), never copied from real transcripts.

## Plan review

Advisor critique (Fable, one round): "approve with fixes". Resolutions:

- Queue reset per response, spawn-result guard, no completion-order zip for CLI
  conversations, positional-id prefix — folded into Decisions.
- `preTokens` additivity — confirmed on a real record (cache read > input).
- Normalize-cache staleness after the bump — not an issue: `loadFile` calls
  `prepare()` every load.
- `interAgentSignals` — unchanged; read only for `mid-run` agents.
- Chunk C split into C1/C2; Chunk D re-tiered complex and depends on C1 only.
- Acceptance gaps (missing image, Windows path, sidechain compaction row,
  mixed typed/`GENERIC` response, nested flat-args grandchild, identical
  prompts) — added.
- CLAUDE.md gotcha edits — added to the final step.
- Not adopted: a new fitness test pinning `COMPACTION_SIGNAL` to emitted rows —
  no review has found that class of bug, and the project adds rule tests only
  then.

## Risks / open questions

- **Desktop zero tokens (E):** the capability is per connector, not per root.
  If the desktop app's transcripts lack the token fields, its sessions show
  "0 tokens / $0" instead of n/a and pull Antigravity's per-session averages
  down in `/api/analytics/agents`. Not verifiable here (no desktop data on
  this machine); the availability note says tokens come from the CLI.
- **Compaction call not counted (E):** the `CHECKPOINT`'s summarization call
  is billed (observed ≈ 95k prompt + 4k output tokens) but a compaction row
  is not an event, so every compacted session undercounts by about that much
  per compaction. Accepted for consistency with the other agents; stated in
  the availability note and `docs/usage.md`.
- **`none` usage class now unused (E):** no shipped connector is `none`, so
  the null-not-zero branches in `routes/analytics-agents.ts` and the Live
  page's "not recorded" label have no fixture. Kept for a future format
  without usage; removing the class is a separate decision.
- **Cost is an estimate (E):** `gemini` family rates until LiteLLM or
  `pricing.json` has the exact id; whether `output_tokens` includes thinking
  is unknown.

- **Scope:** Chunk D approved by the user (2026-12-05), including the batch
  `edit_file` form. The `GENERIC` pairing (C1) is beyond the draft but
  required: the exact subagent linkage reads the spawn result it pairs.
- **Schema-number collision** with parallel branches — resolve at rebase.
- The schema bump rebuilds every user's index on upgrade (minutes on a large
  history), as every earlier bump did.
- Positional pairing assumes results follow their calls before the next
  response; a call left open by a cancel or crash stays open, as in Claude
  Code.
