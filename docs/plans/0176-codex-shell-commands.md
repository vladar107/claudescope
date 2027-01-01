# 0176 — Codex shell commands and their exit codes

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#286](https://github.com/vladar107/claudescope/pull/286)

## Context

Codex runs shell commands from inside a JavaScript `exec` call. ClaudeScope showed the script
instead of the command, and a command that failed looked like a success, because the script itself
completed. In one set of local sessions 5,500 calls showed as `exec` and 250 as `Bash`, and of 390
failed commands most were not counted as errors.

Since 0.147 Codex writes an `item_completed` record of type `CommandExecution` for each command,
with the command, its output, the exit code and a status.

## Goal

A command that Codex ran shows as a `Bash` call, and one that ended with an exit code other than 0
is a tool error.

## Decisions

- **A script that only runs one fixed command becomes the `Bash` call** — it keeps the id of the
  call, and needs no record. So older sessions and the copies in a fork show the same. The script
  may print what it likes, but it must start with the command and name no other tool.
- **Any other script stays, with its commands next to it** — each recorded command is a `Bash` call
  with the id `<call id>#<n>`, its own output and its own error, in one sequence with the recorded
  file edits ([0171](./0171-codex-recorded-file-changes.md)). Such a script counts as a call too, as
  it does for file edits. Showing only the commands was rejected: the script may do other things.
- **The exit code comes from the record, else from the printed result of the tool** — a script that
  prints only the output does not tell the exit code. Without a record, such a command is not an
  error, and a script with several commands shows as before.
- **A failed command's result starts with `Exit code: <n>`** — the script's output does not have it.
- **A command belongs to the call that started it** — first by the process id that the output of the
  call names, then by the same command text, then to the script that runs. A command that outlives
  its script gets the recorded output as its result.
- **Skill loads count once** — a script with recorded commands leaves the skill names to them.
- **Commands that the user ran with `!` are left out** — no call belongs to them.
- **`indexRevision` 4** — Codex rollouts are read again once.

## Approach

1. `codex/scripts.ts` holds the reader of static scripts, moved from `normalize.ts`, and recognizes
   a script with one command.
2. `codex/commands.ts` reads the record and the printed result.
3. `parseRollout` gives each record to its call and adds the results.

## Testing

Integration tests for both kinds of script, with and without records, background commands, a fork
without records, a declined command and skill names. Checked on local sessions: every recorded
command is shown, and every failed one is an error.

## Risks / open questions

- The output of a command in a script with several is stored twice, in the script's output and in
  its own. This adds about 6% to the text of the sessions that were checked.
- Errors of older sessions stay too low where the scripts print only the output.
