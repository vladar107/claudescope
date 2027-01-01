# Command line

## Commands

```bash
claudescope            # = claudescope start
claudescope start      # start in the background (idempotent), open the browser
claudescope stop       # stop the background server
claudescope restart    # restart it
claudescope status     # is it running? is an update available?
claudescope open       # start if needed, then open the app in your browser
claudescope open --session <id> [--around <uuid>]  # open an exact session/message
claudescope logs -f    # tail the server log
claudescope update          # upgrade to the latest published version and restart
claudescope pricing update  # fetch current model prices (LiteLLM) into the local rate table
claudescope help            # full usage

# options: --port <n>   (default 4317, or $PORT)
#          --no-open    (don't open the browser on start)
```

Updating later is just `claudescope update` (or `npm i -g @vladar107/claudescope@latest`).

## Scripting

The same lookups work from the terminal — read-only query subcommands that
start the background server on first use and print tables (or raw JSON with
`--json`, handy with `jq`):

```bash
claudescope search "duckdb lock" --limit 5      # the 5 best sessions: where did I hit this before?
claudescope search --literal "ENOENT: no such file" --limit 5  # exact string, no ranking
claudescope sessions --agent codex --sort cost  # priciest Codex sessions
claudescope sessions --cwd "$PWD" --branch "$(git rev-parse --abbrev-ref HEAD)" # this project + branch
claudescope session <id> --around <uuid>        # open a search hit, windowed
claudescope session <id> --tail 20              # last 20 turns
claudescope open --session <id> --around <uuid> # open that hit in the web app
claudescope analytics --group-by day --timezone Europe/Amsterdam --json | jq '.rows[] | [.key, .costUsd]'
claudescope analytics --group-by model --project <id> --from 2026-06-01  # one project's spend
claudescope sessions --machine laptop           # sessions recorded on a synced machine
claudescope resolve --session <id> --cwd "$PWD" --json  # which session is this terminal?
claudescope digest --from 2026-06-23 --to 2026-06-29 --timezone Europe/Amsterdam
claudescope insights --agent codex              # what to change in how you use Codex (last 30 days)
claudescope corrections --agent codex           # where you had to correct it
claudescope live --window 5                     # what each agent is doing right now
```

`live` is the one query that never starts the server: when it is not running it
prints an error and exits with code 3, so a poller can't undo `claudescope stop`.
A server that is running but not answering exits with code 4 instead.
`--full` keeps the last assistant text's newlines and returns up to 4000
characters of it and of each open tool call's input.

`--literal` matches the query as one case-insensitive substring over transcript
text, failed tool-result bodies, tool names and skill names (newest first, no
ranking) — the way to find an error message the agent never restated in prose.

`sessions --cwd <path>` resolves to the project for that working directory
locally, without a separate `projects` lookup, and is exclusive with
`--project`. It is an exact project match: a subdirectory of a project finds
nothing (use `resolve --cwd` for the nearest ancestor project), except a Claude
Code worktree (`<repo>/.claude/worktrees/<name>`), which belongs to `<repo>`;
`--branch <name>` filters to that git branch; `--surface <value>` keeps
Claude Code and Codex sessions started from that client (`cli`, `claude-desktop`,
`claude-vscode`, `zed`, `sdk-ts`, `Codex Desktop`, `codex_exec`, …); `--q <text>` matches the title,
branch, id, or model; `--limit/--offset` page the list (20 rows by default).
`session` prints a pageable window of turns as Markdown (`--offset/--limit`, `--redact` to mask
paths/secrets); `--tail N` prints only the last N turns and is exclusive with
`--offset/--limit/--around`. `--json` returns the raw API response unredacted.
`open` starts the daemon lazily and preserves its configured port; session ids
and message anchors are URL-encoded before the browser opens. See
`claudescope help` for the full flag list.

`analytics --project <id>` restricts every grouping (project, model, day,
agent, tool, skill) to that project's sessions; take the id from `projects` or
from `resolve`.

`insights --agent <id>` ranks findings for one harness: failures that keep
repeating, refused calls, interrupts, context pressure, its most expensive
model on sessions that changed no files, and skills, subagents or MCP servers
that went unused, and known formats of keys and tokens that landed in a transcript
(masked, with a note while some sessions are not scanned yet). Each finding carries its evidence (`session <id> --around
<uuid>`), a weekly trend, an estimated saving where one is computable, and the
config file the change belongs in. Checks the harness's transcripts can't
support are listed as unavailable. Take `--project`, `--from`/`--to` (default:
the last 30 calendar days) and `--machine`.

`corrections --agent <id>` lists your messages that correct one harness, with the
tool, the changed file and the agent's words just before, grouped by tool. They are
found by their opening words, such as "I said", "why did you" or "no, …", in English
only. About one in four is not a correction, and one in other words is missed. It
takes the same options as `insights`.

`search`, `sessions`, `analytics`, `insights`, `corrections`, and `digest` take `--machine <id|name>` to keep what
was recorded on one machine. The value is a machine id or a name, matched in
this order: an id in any case, an exact name, then a name in any case. A name
that two machines share needs the id. A value that matches no machine is an
error that lists the known machines as `"name" (id)`, also with `--json`; the
`machineId` and `machineName` fields of `sessions --json` show them too. The
MCP `search_transcripts`, `list_sessions` and `get_analytics` tools take the same
`machine` input. Agent memory is not synced: `search --scope memory|all` finds it
only without `--machine` or with this machine, and says so for another one (not
with `--json`).

`resolve [--session <id>] [--cwd <path>]` answers "which session is this
terminal running?" for editor and multiplexer integrations. At least one flag
is required. A `--session` id the index knows wins (`match: "id"`), unless
that session is not live while others in its project are: a terminal
integration can keep reporting a pane's first session after the agent started
a new one (Claude Code's `/clear`), so that gives `ambiguous` with the live
sessions first and the id's session last. An unknown id falls back to `--cwd`. `--cwd` picks the project whose directory equals it,
else the nearest ancestor project by whole path segments (after resolving
symlinks such as macOS `/tmp` → `/private/tmp`); a project at your home
directory or `/` never counts as an ancestor. Within that project, one live
session gives `live`, several give `ambiguous` (newest first), and none gives
the newest session as `recent`. With `--json` it prints
`{ match, project: { id, cwd, match: "exact" | "ancestor" } | null, sessions: [{ meta, live }] }`
where `match` is `id`, `live`, `recent`, `ambiguous`, or `none`. It exits 0
for every match, `none` included, and non-zero only for usage or server errors.

Analytics and digest date-only bounds are inclusive calendar days in the
selected IANA time zone. The CLI defaults to the machine's time zone (falling
back to UTC); use `--timezone UTC` or another zone to make a script explicit.
ISO timestamps with `Z` or an offset always identify exact instants, while the
time zone still controls day grouping and streaks. The MCP `get_analytics` tool
accepts the equivalent optional `timeZone` input and has the same local default.
Claudescope keeps indexed timestamps UTC-normalized; the selected zone changes
query interpretation, not stored transcript data.
