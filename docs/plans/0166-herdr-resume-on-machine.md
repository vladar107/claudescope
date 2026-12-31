# 0166 — herdr plugin: resume a session on its own machine

- **Status:** done
- **Date:** 2026-12-31
- **PR:** [#264](https://github.com/vladar107/claudescope/pull/264)

## Context

The herdr search popup lists sessions synced from other machines, but can only
open them in the browser. herdr 0.9.5 runs its commands on saved SSH machines
with `herdr --machine <label-or-id> <command>`. This spike asks whether the plugin
can use that to resume such a session where it belongs.

## Goal

**Yes, it can.** Enter on a synced session opens a tab on its machine with the
agent resumed in the session's real folder. The user then needs one click: herdr
has no command that switches the window to another machine.

## Findings

Tried with two herdr 0.9.5 servers in separate home folders on one Mac, a stub
`ssh`, a stub `claudescope` and an attached client.

- **Opening a pane works.** Tab, pane and plugin pane commands are all forwarded
  and take about a second.
- **The user does not see it at once.** The window stays on the current machine.
  The new tab is there after a click on the machine in the sidebar, but only if
  `tab focus` follows `plugin pane open`: `--focus` alone leaves a client that has
  viewed that machine before on its old tab.
- **The other machine knows the folder and the command.** Its own `claudescope
  session <id> --json` returns both, because the session is local there.
- **`plugin pane open --env` carries the session id** to the plugin on the other
  machine. No shell command is built here from synced data.
- **Failures are distinct.** An unreachable machine fails before anything runs, and
  herdr never falls back to the local machine. A missing plugin, an older plugin and
  a server without a workspace return `plugin_not_found`, `plugin_pane_not_found`
  and `no_active_workspace`.
- **A live session is detected on its own machine**, where the existing question
  "Resume anyway?" appears in the new tab.

## Decisions

- **The plugin on the other machine does the resume.** Rejected: typing the command
  into a remote pane, because this machine knows neither the real folder nor
  whether the session is live. Rejected: a local split with `ssh -t`, which is
  visible at once but ends the agent when the connection drops.
- **Match by name, else ask, and verify by id.** A Claudescope machine name that
  equals the label of one enabled herdr machine, ignoring case, selects it. The
  defaults often differ (`Name.local` against the SSH host), so without a match the
  user picks a machine from the list. Commands use herdr's profile id, because its
  labels are case-sensitive and can be ambiguous. The other side compares its own
  machine id with the expected one and refuses an empty or different one, so a wrong
  choice resumes nothing. Rejected for now: a mapping in `.env`.
- **Continuing always means herdr, opening always means the browser.** Enter and
  Ctrl-F resume or fork on the session's machine and never offer the browser. When
  that fails (no saved machine, unreachable, plugin missing, disabled or older), the
  popup names the reason and goes back to the list. Ctrl-O opens the browser, as for
  every session.
- **No automatic retry.** A failure without a herdr error code may come after the tab
  was created, so the message says that it may exist.
- **Claudescope's server and API do not change.** Its resume stays local-only.

## Approach

1. Fix the local resume first. `csh_resume` passes `--cwd=<path>` to `pane split`,
   which herdr 0.9.5 rejects. The remote side uses the same function.
2. Add a `resume` pane to the manifest and `bin/resume-here.sh`. It checks the
   machine id, loads the session, asks which sessions are live and calls
   `csh_resume`, which splits off a normal shell. `live` never starts Claudescope,
   and one that has just started can answer from before it stopped. So unless
   Claudescope was already running there, a "not live" does not count and the pane
   asks.
3. Give `csh_resume` a mode that never forwards, for use in that pane. Errors there
   are also printed and wait for a key, because herdr can drop a notification.
4. In the popup, remove the browser question: Enter and Ctrl-F go straight to the
   machine. Print "connecting to <machine>…", as SSH may take 15 seconds to fail.
   First run `plugin list` on that machine: it changes nothing and shows whether the
   machine answers. Not `machine status`, which can report an error for a
   server that takes commands. Then open the pane and focus its tab. On
   `no_active_workspace`, create a workspace and open the pane again.
5. Say in the popup and in a notification that the session is open on that machine
   and needs a click in the sidebar. herdr shows no notifications by default, so the
   popup prints every message and waits for a key.
6. Document the requirements: a saved herdr machine, and this plugin version on both
   sides.

## Files affected

- `plugins/herdr/herdr-plugin.toml`, `plugins/herdr/bin/resume-here.sh`,
  `plugins/herdr/bin/lib.sh`, `plugins/herdr/README.md`.
- `plugins/herdr/test/run.sh`, its fixtures and its stub `herdr`, which must refuse
  `--option=value` as herdr does.

## Testing

Cases in `run.sh`: match, no match, two matches, Claudescope stopped there, each
herdr error, wrong machine id, live session, fork. Then once by hand between two
real machines.

## Risks / open questions

- Not tried: a real SSH connection, a Linux machine, a real agent, and a real
  `claudescope` in the remote pane.
- Plugins run on the machine that is selected in the sidebar. With another machine
  selected, the popup knows only the machines saved there.
- A connection that stalls after the first check can hold the popup, as herdr sets
  no time limit on the request itself.
- `tab focus` also moves the view of anyone else attached to that herdr server.
- The one click (or `prefix+w`) stays until herdr can select a machine from the
  command line.
