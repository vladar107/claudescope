# Supported agents

Claudescope reads each agent's transcripts from its home directory and never writes to them.
Every source is optional: a directory that doesn't exist is skipped. To point a source somewhere else, see
[Configuration](configuration.md); to add another agent, see
[adding an agent connector](../CONTRIBUTING.md#adding-an-agent-connector).

| Agent | Transcripts read from |
| ------------------------------------------------- | --------------------------------------------- |
| [Claude Code](https://claude.com/claude-code)     | `~/.claude/projects/**/*.jsonl`               |
| [OpenAI Codex](https://openai.com/codex)          | `~/.codex/sessions/**/rollout-*.jsonl`, `.jsonl.zst`, and `~/.codex/archived_sessions` |
| [JetBrains Junie](https://www.jetbrains.com/junie/) | `~/.junie/sessions/session-*/events.jsonl`  |
| [pi](https://pi.dev)                              | `~/.pi/agent/sessions/**/*.jsonl`             |
| [opencode](https://opencode.ai)                   | `~/.local/share/opencode/opencode.db` (SQLite) |
| [GitHub Copilot CLI](https://github.com/features/copilot) | `~/.copilot/session-state/**/events.jsonl` |
| [Google Antigravity](https://antigravity.google) | `~/.gemini/antigravity-cli/brain/**/transcript_full.jsonl` |
| [xAI Grok CLI](https://x.ai) | `~/.grok/sessions/**/chat_history.jsonl` |
| [FreeHand](https://github.com/microsoft/FreeHand) | `~/.freehand/sessions/*/log/journal.jsonl` |

## What each agent records

Formats differ, so the same view can look different per agent. What an agent does not record shows as
"not recorded" or *n/a*, never as a fake zero.

- **Thinking blocks** appear empty because Claude Code stores only a signature
  (and Codex only encrypted reasoning), not the plaintext — the app notes this
  explicitly. (Not a bug.)
- **Claude Code sessions started in Zed** are marked "Zed" on the machine where Zed
  runs. Their transcripts do not name it, so the session ids come from Zed's own database.
  On other machines they show as "SDK".
- **Codex titles are the names that Codex gives its sessions**
  (`~/.codex/session_index.jsonl`). Older sessions have none, so their title falls
  back to the first user message. **pi** stores no titles at all.
- **Codex compresses older sessions.** The ChatGPT desktop app turns a rollout that
  is a week old into `rollout-*.jsonl.zst`. Claudescope reads both forms and shows
  them as the same session.
- **Archived Codex sessions stay.** They show like the others, and sync uploads them. Codex
  does not resume an archived session, so its resume command runs `codex unarchive` first.
- **Codex sessions name their client**, such as "Codex Desktop" or "GoLand". A chat that
  was started in the desktop app outside of a project is in the **"(no project)"** group;
  resume still uses its own folder.
- **Codex runs commands from scripts.** A script with one fixed command shows as that
  command. Any other script stays, with the commands that Codex recorded next to it. Older
  versions of Codex recorded no commands, so some failed ones are not counted as errors.
- **Junie sessions render differently.** Junie records an event-sourced UI stream
  rather than a chat log, so a session reads as tool / terminal / file blocks plus
  a final result — there's no assistant prose or thinking to show. Pasted
  screenshots are surfaced inline. Older Junie sessions don't record a working
  directory and group under an **"(unknown — Junie)"** project.
- **pi reasoning renders in full.** Unlike Claude Code / Codex, pi stores the
  plaintext of its thinking blocks, so they show real reasoning rather than an
  empty placeholder. pi keeps no memory in its home dir, so it contributes nothing
  to the memory viewer.
- **opencode is SQLite-backed.** opencode stores all sessions in one SQLite
  database (`opencode.db`), not per-session files; Claudescope reads a temporary
  copy of it, so nothing in opencode's folder changes. The copy needs free disk
  space. On a file system that cannot clone files, such as ext4 or NTFS, new
  messages from a database of several gigabytes can show up a minute or more late.
  Its reasoning renders in full (plaintext), its file edits (made via
  `apply_patch`) show in the **Files changed** tab and as diffs, and pasted
  screenshots embed. Like pi, it contributes no memory.
- **GitHub Copilot CLI records an event-sourced stream**
  (`~/.copilot/session-state/<id>/events.jsonl`). Cost is **session-level** — only
  a cleanly-closed session reports tokens, so a crashed or still-running one shows
  no cost. Reasoning is encrypted (renders empty, like Codex). File edits show in
  the **Files changed** tab; a denied edit is shown but doesn't count as a change.
  Pasted screenshots embed when screenshot-saving is enabled (otherwise a marker
  remains). Its global `copilot-instructions.md` appears in the memory viewer; it
  keeps no per-project memory.
- **Google Antigravity records tokens per response**, in the CLI and the desktop
  app. Cost is an estimate at `gemini` family rates until its model id has a rate
  of its own, and a compaction's own model call is not counted. Transcripts of
  older desktop apps may carry no token counts and show zero. Reasoning renders in full —
  like pi, it stores the plaintext of its thinking blocks. Subagents run as
  separate conversations and are shown nested under the call that spawned them.
  Titles come from the app's own list of conversations. A chat that was started
  outside of a project is in the **"(no project)"** group.
- **xAI Grok CLI spreads a session across three files** (`chat_history.jsonl` +
  `updates.jsonl` + `summary.json`). Timestamps and token usage come from
  `updates.jsonl` (recorded once per user turn), so a session whose updates file
  is missing or truncated still renders but reports zero tokens. Reasoning
  **summaries** render in full (plaintext, like pi). File edits show in the
  **Files changed** tab, pasted screenshots embed, and subagents run as sibling
  sessions shown nested under the call that spawned them. Grok's experimental
  memory is not surfaced.
- **FreeHand is read from its journal** (`log/journal.jsonl`), which keeps
  everything the model later cut from its own context. Tokens are recorded per
  model call, reasoning summaries render in full, and bash output comes from
  `log/outputs/`. A command that exited non-zero or timed out counts as a tool
  error. Older FreeHand versions edited files with an `apply_patch` tool; a
  patch that applied shows in the **Files changed** tab, a failed one does not. Compactions count FreeHand's own `compaction` records and the context
  edits you make between turns; the model's routine trimming of its context
  does not count. FreeHand has no subagent tool: a `freehand -p` run started
  from a session lists as its own session. A fork's copied history is priced
  once, in the session it came from. Turns taken back with a rewind stay
  visible. A stopped turn counts as an interrupt. The global
  `~/.freehand/AGENTS.md` shows in the memory viewer, and the MCP servers and
  hooks from `~/.freehand/config.json` show on the Extensions page.
