# Connectors — agent guide

Format facts and rules that the code does not show. The checklist for a new
connector is in
[`CONTRIBUTING.md`](../../../../CONTRIBUTING.md#adding-an-agent-connector), and
what users see per agent is in [`docs/agents.md`](../../../../docs/agents.md).

## Rules for every connector

- Link subagents only by what the format records. An empty or ambiguous match
  stays detached; no fuzzy matching.
- An edit becomes a canonical `Write`/`Edit`/`MultiEdit` only when it succeeded.
  A failed, denied or unconfirmed one keeps its raw name, so Files changed never
  lists it.
- `RawEvent.sessionId` holds the index's session id.
- `prepare` passes `null` to `cache.write` for a transcript that it could not read. That
  throws, so the session keeps its rows. No usable records give an empty list.
- `discover` reports a folder or file that is there but cannot be read, and goes on with
  the rest. Use `listDir` and `statSource`: a swallowed error deletes sessions.
- While a parent cannot be read, a subagent keeps the session that `lastPrepared` of the
  cache names. A side file that the rows depend on goes through `assertReadable` in `prepare`.
- When a side file only adds text and failing the load would cost more, `prepare` returns its
  path instead. The rows are stored, and the transcript is loaded again once it can be read.
  Tell `cache.write` that the rows are not complete, or the secret scan trusts them.
- Read another app's SQLite database through `readForeignDatabase`, which reads a
  copy: even a read-only open can create or delete files beside the database. For a large
  one that is read often, use `readSharedCopy`.
- A chat that the user started outside of any project gets `NO_PROJECT_CWD`, the same group
  for every agent. `(unknown — <agent>)` means that the folder is not recorded.
- Declare `transcriptSql` only if each event row depends on its own line alone,
  and `fixedEditCalls` only if an indexed edit call never changes.
- `secretScan` must see the whole text of a message. If the page cuts tool output,
  give the scan the full one in `scan_texts`, as FreeHand does. A change to the texts
  bumps `SCAN_REVISION` in `scan-texts.ts`, not `indexRevision`.
- A command that ends with an exit code other than 0 is a tool error, whatever the command.
  Take the code from a field, else from the tool's own header, never from the output.
- Compactions are synthesized as Claude Code's `system`/`compact_boundary` row.
  Count one marker per compaction.
- Context size needs one usage row per model call. Junie, Grok and Copilot record
  only totals, so theirs is absent.

## Skills, subagents and extension config

- They are read live, never indexed. Usage comes from `events.skill_names` and
  `events.subagent_names`.
- A skill load is a canonical `Skill` call or a call that names
  `…/skills/<name>/SKILL.md`. Never map a file read to a `Skill` block.
- An untyped spawn records no subagent name. Built-in subagents are never
  hardcoded.
- **Build config entries only through `connectors/extensions/`**, which redacts
  them. `~/.claude.json` also holds OAuth data: read only its `mcpServers`.
  Extend `extensions-secrets.test.ts` for every new source.
- A redaction pattern must be linear, or one long word blocks the server.
- **Files in a repository are untrusted.** Read them only at the project root of a
  local project, after `isReadableRepoConfig`, and frontmatter through
  `readHead`. Links can loop, leave the repository, or name a device or a network
  mount, so check a path by its text before any disk access.
- An agent that is not installed must not appear because a repository, or another
  agent, holds a file it would read.
- `null` means the agent has no such concept; an empty list means none are set up.
- Security checks are opt-in and send package identity only. An unknown launch
  flag makes a row "not checkable". A private repository never reaches skills.sh.
  An incomplete answer is never shown as clean, and nothing is shown as "safe".

## Claude Code

- Thinking is stored as a signature only, so it renders empty.
- A line that names none of `READ_TYPES` is skipped before parsing. Add a record
  type there when the thread starts to use it, or it vanishes without an error.
- One message is split across rows that repeat its usage; dedup by `message.id`.
- A nested subagent is a sibling file in the same `subagents/` directory. Its meta
  names the call (`toolUseId`) and the parent (`parentAgentId`).
- Compactions: some files hold both a `compact_boundary` and an
  `isCompactSummary` row for one compaction. Boundaries win.
- Zed's sessions record `sdk-cli`. Only its database names them, and it may do so after the
  transcript is indexed: `zed.ts` lists them in every pass, and reads nothing but ids.
- Discovery reads a directory again when its `ctime` changed; `mtime` can be set
  back.
- A background subagent's report is a user record with `isMeta`, and only that flag
  tells it from the same words typed by a user.
- The harness added every user record with `isMeta`, such as a hook's feedback or the text of
  a skill. Not all that it adds have the flag: a task notification, a compaction summary and
  a command's output do not. `[Image: …]` lines have it, for an image of the user or of a tool.
- A message that arrives during a turn, from the user or not, is only a `queued_command`
  attachment; `queued-prompt.ts` makes it a user record. Its time is when it was sent, its
  place in the file when Claude received it. One with `forwardedIntent` is background for a
  new subagent, not a message.
- A subagent ends with a `SubagentHandback` call, not with a text. Its result says
  `"success":false` without `is_error` when the report was not delivered.

## Codex

- Codex compresses a rollout that is a week old to `.jsonl.zst` and keeps its mtime. When
  the session continues, it restores the `.jsonl` first. If both exist, the `.jsonl` counts.
- `codex archive` moves a rollout, with those of its subagents, to the flat folder
  `archived_sessions/` beside `sessions/`. Codex resumes it only after `codex unarchive`,
  which moves it to the folder of the date in its name.
- **Open a rollout only through `rollout-file.ts`.** In the index, the cache and sync it
  always has its `.jsonl` path below `sessions/` and the size of its content. Code outside the
  connector that opens a transcript asks `compressedFile` and `storedPath` first.
- Node 22.15 decodes a cut `.zst` without an error, so check that the frame is whole.
- Reasoning is encrypted.
- The title is the last `thread_name` of a session in `session_index.jsonl`, which is
  beside `sessions/` and in a mirror inside it. A name that only repeats the start of the
  first message is no title. Names change after the transcript, so `discover` puts them in
  the size and the time (`nameMark`).
- Subagent rollouts are separate files, keyed under their root thread. Old output
  links by `agent_id`, new output by `task_name` and the child's `agent_path`.
- `apply_patch` arrives as `custom_tool_call`, or inside a JavaScript `exec` call.
  Only one static call is unwrapped. For any other script the edits come from its
  `FileChange` records (`item_completed`), and the raw call stays.
- A patch may name a file relative to the folder of its turn (`turn_context.cwd`), which can
  change during a session and is copied into a fork. The records have full paths.
- Such a record has an id of its own, so it belongs to the script that runs then
  (`scriptOf`). A fork may copy a call without its records, so never prefer them
  for a static patch: the copy's edit would count twice.
- A script that only runs one static command becomes its `Bash` call, without a record too.
  For any other script the commands come from its `CommandExecution` records, next to the
  raw call. A command can end after its script: match it by process id, then by its text.
- Tool output is a string or an array of text items.
- A changed rollout is normalized again in full on purpose, because rows depend on
  records elsewhere in the file.
- A fork replays the parent's records with new timestamps and no marker. Tell
  copies by their UUIDv7 turn id (`copiedPrefixLength`), never by timestamp.
- The desktop app gives a chat without a project its own folder,
  `~/Documents/Codex/<date>/<first words>`. `outsideProjectSql` groups these at the session,
  so the events keep the folder that resume needs.
- The compaction marker is the top-level `compacted` record. The `compaction` item
  and the `context_compacted` event belong to the same one.

## pi

- `cwd` is on the `session` line and tool results are separate records. The
  model comes from each assistant message, not from `model_change`.
- The native parent chain runs through non-message records, so `parentUuid` is
  synthesized.
- Subagent runs are linked by path, `<session>/<runId>/run-N/`, at every depth.

## opencode

- One SQLite database with all sessions, read through `readSharedCopy`. A session is a
  synthetic file `<dbPath>#<id>`.
- `discover()` throws on an unreadable database, so its sessions are kept.
- Edits come from `apply_patch` metadata. Child sessions carry `parent_id`, and
  the parent's `task` part names the child.
- A command that failed has the status `completed`; its code is in `state.metadata.exit`. That
  is null after a timeout or an abort, and absent for a command that the user ran with `!`.

## GitHub Copilot CLI

- Tokens exist only in `session.shutdown`, so a session without it costs zero.
- Subagents are inline: `agentId` on an event is the id of the spawning `task`
  call.
- Compaction is `session.context_changed` with reason `compaction`.
- `success` is true for a command that ran, whatever its exit code. The code is in
  `shellExecution` (seen from 1.0.95), in the telemetry when it is not 0 (from 1.0.62), and in
  older releases only in the last line of the result.

## Google Antigravity

- Read `transcript_full.jsonl`, never the buggy `transcript.jsonl`. `cwd`
  comes from `~/.gemini/<surface>/history.jsonl`, which only the CLI writes, or else from
  `conversation_summaries.db`, as the title does. Both can change after the transcript, so
  `discover` puts them in the size and the time (`sideFactsMark`).
- `conversation_summaries.db` holds the text of all conversations. It must never be uploaded:
  `conversation_summaries.jsonl`, made for the upload, stands for it in a mirror.
- The CLI and the desktop app (seen in 2.43.1) answer each call with a `GENERIC`
  record by position; one missing result makes the whole response uncertain.
  Older desktop apps write typed records.
- Subagents are separate conversations. The CLI's spawn result names the child;
  otherwise the exact prompt links it. Never pair by completion order.
- `cache_read_tokens` is not part of `input_tokens`. Transcripts of older
  desktop apps may have no tokens.
- A compaction is a `CHECKPOINT` that starts `# Resuming from a compaction`, not
  the desktop's `{{ CHECKPOINT n }}`.

## Grok

- A session is a directory: messages in `chat_history.jsonl`, times and usage in
  `updates.jsonl` (once per user turn), `cwd` and title in `summary.json`.
- `cachedReadTokens` is part of `inputTokens`.
- A user row without `prompt_index` is injected context and is skipped.
- The link to a subagent is only in the parent's `subagents/<child-id>/meta.json`.
- An MCP call is `use_tool` with `<server>__<tool>`. Its `{file}` form gets its
  target from `updates.jsonl`.
- Plugins follow Grok's own rules, not `readPluginBundle`: the highest config layer
  that has a list replaces it, only the first manifest counts, and a repository
  turns on only the plugins it keeps itself.

## FreeHand

- Read `log/journal.jsonl`, never `transcript.json`, which the model rewrites.
- `input_tokens` includes cached and cache-write tokens.
- Tool calls pair in order with the next result of the same tool. A refused call
  has no result.
- Compactions are `compaction` records and the `transcript_edit`s made `between
  turns` that shrank the context, not the model's own trimming. The compaction
  call itself is a usage-only sidechain row.
- A fork copies the journal but not `log/outputs/`. Find an output by its recorded
  session id under the root the session came from, not the local one.
- `freehand -p` children record no parent, so they stay separate sessions.

## Junie

- An event stream without assistant prose or thinking. Old sessions have no `cwd`
  and go to the `(unknown — Junie)` project.
- Child sessions are started by a plain `junie …` command with no recorded link.
  They stay separate on purpose.
