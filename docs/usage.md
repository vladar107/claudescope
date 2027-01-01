# Usage notes

- **First launch** builds the app and indexes your transcripts in the background
  (a few seconds). The browse/search/analytics views populate once indexing
  finishes — `/api/health` reports `{"ready":true}` when it's done.
- **After an upgrade** that changes how transcripts are indexed, all your sessions
  stay visible while the app reads the affected transcripts again in the
  background. Until that finishes, some figures can still be the old ones; the
  Projects page shows the progress.
- **New sessions appear automatically.** The app re-scans on an interval
  (`REINDEX_INTERVAL_MS`, default 15s) and incrementally picks up new or updated
  transcripts — including the session you're currently running — without a
  restart. In an open session, hit **⟳ Refresh** (or ⌘R / Ctrl+R) to pull the
  latest messages in place without losing your scroll position. Each scan is
  near-free when nothing changed; you can also force one with `POST /api/reindex`.
- **Live states are inferred from the transcript**, never from the agent
  process (which Claudescope never sees). A session is *idle* when its last
  turn ends in text, *working* or *running a tool* otherwise, and *possibly
  stuck* when it has written nothing for the threshold you pick — a long
  command and a pending approval look the same. What each agent cannot record
  shows as "not recorded" rather than zero: Copilot's cost lands only at session
  end, mid-run messages between agents exist only for Claude Code and Codex, and
  Junie records no subagent linkage at all.

## Sessions that an agent deletes

Some agents delete old transcripts. Claude Code does so after 30 days
(`cleanupPeriodDays`), and the session then leaves Claudescope too. Turn on
**Settings → Deleted sessions** to keep them. It is off by default, works without
sync, and covers every project on this machine.

- Claudescope makes a hard link to each transcript in `~/.claudescope/kept/`. It
  takes no extra space while the agent still has the file, and keeps the content
  once the agent has deleted it.
- A session that you delete in the agent on purpose is kept too. It shows a
  **kept** badge, and its page has a **Delete** button. Settings shows the space
  that kept sessions use and can delete all of them, or limit them by age and size.
- A kept session cannot be resumed, and sync does not upload it. Deleting it here
  does not delete what sync has already uploaded.
- When you point a source to another directory, the sessions of the previous one
  count as deleted and are kept.
- When an agent deletes only a subagent's transcript, it stays hidden until the
  agent deletes the main transcript too.
- The agent's own file always counts first. If an agent that is still open writes a new,
  shorter transcript for a session it had deleted, that one replaces the kept one.
- opencode is not supported, as it keeps all sessions in one database. Neither are
  agents whose directory is on another disk than `~/.claudescope`. Settings says so.
- To rebuild the index, delete `index.duckdb*` only. Deleting `~/.claudescope/kept`
  deletes the kept sessions for good.
