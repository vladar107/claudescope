# Configuration

All optional — set via environment variables.

| Variable              | Default                | Description                                                            |
| --------------------- | ---------------------- | ---------------------------------------------------------------------- |
| `PORT`                | `4317`                 | Port the app listens on (or `--port <n>`).                             |
| `CLAUDE_PROJECTS_DIR` | `~/.claude/projects`   | Where to read Claude Code transcripts from. A leading `~` is expanded. |
| `CODEX_SESSIONS_DIR`  | `~/.codex/sessions`    | Where to read OpenAI Codex transcripts from. The folder `archived_sessions` beside it is read too. A leading `~` is expanded. |
| `JUNIE_SESSIONS_DIR`  | `~/.junie/sessions`    | Where to read JetBrains Junie transcripts from. A leading `~` is expanded.|
| `PI_SESSIONS_DIR`     | `~/.pi/agent/sessions` | Where to read pi transcripts from. A leading `~` is expanded.          |
| `OPENCODE_DATA_DIR`   | `~/.local/share/opencode` | Dir holding opencode's `opencode.db` (read-only). Honors `$XDG_DATA_HOME`; override the DB path directly with `OPENCODE_DB_PATH`. |
| `OPENCODE_CONFIG_DIR` | `~/.config/opencode`   | opencode's config dir, holding its own `skills/`, `opencode.json(c)`, and `plugins/` (Extensions page, read-only). Honors `$XDG_CONFIG_HOME`. |
| `COPILOT_SESSIONS_DIR`| `~/.copilot/session-state` | Where to read GitHub Copilot CLI transcripts from. A leading `~` is expanded. |
| `ANTIGRAVITY_CLI_DIR` | `~/.gemini/antigravity-cli` | Where to read Google Antigravity transcripts from. A leading `~` is expanded. |
| `ANTIGRAVITY_DIR`     | `~/.gemini/antigravity` | Where to read Google Antigravity desktop-app transcripts from. A leading `~` is expanded. |
| `GROK_SESSIONS_DIR`   | `~/.grok/sessions`     | Where to read xAI Grok CLI transcripts from. A leading `~` is expanded. |
| `FREEHAND_SESSIONS_DIR` | `~/.freehand/sessions` | Where to read FreeHand transcripts from. Honors `$FREEHAND_HOME`; a leading `~` is expanded. |
| `ZED_DATA_DIR`        | Zed's data folder      | Where to read which Claude Code sessions were started in Zed, e.g. `~/Library/Application Support/Zed` on macOS. |
| `CLAUDESCOPE_HOME`    | `~/.claudescope`       | Where the app keeps its own state (index, pricing copy, logs, PID).    |
| `CLAUDESCOPE_MACHINE_NAME` | hostname    | The name other machines show on this machine's sessions once sync is on. |
| `CLAUDESCOPE_SYNC_ENDPOINT` | unset       | S3-compatible endpoint for sync, as an http(s) origin without a path. |
| `CLAUDESCOPE_SYNC_REGION` | `auto`        | Region used to sign sync requests. |
| `CLAUDESCOPE_SYNC_BUCKET` | unset         | Bucket that holds the synced transcripts. |
| `CLAUDESCOPE_SYNC_ACCESS_KEY_ID` | unset  | Access key ID for the sync bucket. |
| `CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY` | unset | Secret access key for the sync bucket. Overrides the saved one. |
| `CLAUDESCOPE_SYNC_CA_FILE` | unset        | Absolute path of a PEM file with the certificate authority of the sync endpoint, when it is a private one. |
| `CLAUDESCOPE_SYNC_COMPRESS` | on          | Compress this machine's sync uploads. `1` turns it on, any other value turns it off. |
| `CLAUDESCOPE_SYNC_DOWNLOAD` | off         | Set to `1` to download other machines' sessions. |
| `CLAUDESCOPE_SYNC_PUSH_INTERVAL_MS` | `300000` | How often to push this machine's opted-in projects. `0` disables; otherwise at least `60000`. |
| `CLAUDESCOPE_SYNC_PULL_INTERVAL_MS` | `300000` | How often to pull other machines' sessions. `0` disables; otherwise at least `60000`. |
| `CLAUDESCOPE_SECURITY_CHECKS` | off       | Set to `1` to look up MCP server packages on OSV.dev and CLI-installed skills on skills.sh. Sends package names and versions, and skill repository and skill names, only. |
| `CLAUDESCOPE_KEEP_DELETED_SESSIONS` | off | Set to `1` to keep sessions after their agent deletes them. See [Sessions that an agent deletes](usage.md#sessions-that-an-agent-deletes). |
| `CLAUDESCOPE_KEEP_MAX_AGE_DAYS` | `0`   | Delete a kept session this many days after the agent deleted it. `0` keeps it without a limit. |
| `CLAUDESCOPE_KEEP_MAX_SIZE_MB` | `0`    | Delete the kept sessions that were deleted first once all of them together are larger. `0` sets no limit. |
| `DUCKDB_EXTENSION_DIR`| `~/.claudescope/duckdb-extensions` | Where DuckDB keeps its `json`/`fts` extensions. Point it at `~/.duckdb/extensions` to reuse a machine-wide cache. |
| `REINDEX_INTERVAL_MS` | `15000`                | How often to auto-pick-up new/updated sessions. Set `0` to disable.    |

The endpoint, region, bucket, access key, secret, certificate file and download
variables of sync belong to the first storage. Further storages are set up in
**Settings → Sync**.

Each agent source is optional — if a directory doesn't exist it's simply skipped,
so the app works whether you use one agent or all eight.

The source directories and the reindex interval can also be changed from the
web UI's **Settings** page — saved to `~/.claudescope/settings.json` and applied
live, no restart needed. Environment variables always override saved settings.

Examples:

```bash
claudescope --port 8080                                  # custom port
CLAUDE_PROJECTS_DIR=/path/to/exported/projects claudescope  # view someone else's transcripts
CODEX_SESSIONS_DIR=/path/to/codex/sessions claudescope   # point at Codex sessions elsewhere
JUNIE_SESSIONS_DIR=/path/to/junie/sessions claudescope   # point at Junie sessions elsewhere
PI_SESSIONS_DIR=/path/to/pi/sessions claudescope         # point at pi sessions elsewhere
OPENCODE_DATA_DIR=/path/to/opencode claudescope          # point at an opencode data dir elsewhere
COPILOT_SESSIONS_DIR=/path/to/copilot/session-state claudescope  # point at Copilot CLI sessions elsewhere
ANTIGRAVITY_CLI_DIR=/path/to/antigravity-cli claudescope # point at Google Antigravity sessions elsewhere
GROK_SESSIONS_DIR=/path/to/grok/sessions claudescope     # point at Grok CLI sessions elsewhere
claudescope --no-open                                    # don't pop a browser tab
```

The startup banner prints the resolved URL and the source directories in use, so
you can always confirm what it's reading.
