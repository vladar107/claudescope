# 0171 — Codex file edits from the recorded changes

- **Status:** done
- **Date:** 2027-01-01
- **PR:** [#278](https://github.com/vladar107/claudescope/pull/278)

## Context

Codex applies a patch from inside a JavaScript `exec` call. ClaudeScope unwrapped two exact
forms of that script ([0077](./0077-restore-codex-file-change-detection.md)), and both had to
end in `;`. Codex 0.176 leaves the `;` out and puts other calls into the same script, so these
sessions listed no changed file. Scripts that keep the result in a variable, or that apply
patches in a loop, were never recognized.

Since 0.143 Codex also writes an `item_completed` record of type `FileChange` for a patch, with
the absolute paths, the changes and a status.

## Goal

Every patch that Codex recorded as applied is in Files changed, however the script is written.

## Decisions

- **The script first, the record for the rest** — a script that only applies one static patch is
  still unwrapped, now also without the last `;`. A fork copies the calls but not always the
  records, and a script can hold a relative path where the record has an absolute one. Reading
  such a call from the record would give the copy another path, and the edit would count twice.
  So a record only confirms such a patch, when the output of the call is missing or came early.
- **The raw `exec` stays next to recorded edits** — the script may do other things, and its
  output may tell more than the patch. The edits get the ids `<call id>#<n>`, so they count as
  calls of their own, as the files of one patch do.
- **Only `completed` counts** — a declined patch has a record with the status `declined`, and a
  patch that did not apply has none. A patch that was applied before its script failed is listed.
- **A record belongs to the script that runs at that moment** — its id names no call. When
  several run, a script with a static patch takes only a record of the files in its patch, and
  otherwise the latest one that names the tool wins. A call that lost its output takes nothing
  after its turn. A record with the id of a direct call belongs to that call, which covers a patch
  that Codex took from a shell command.
- **Edits appear with the output of the call** — until then Live shows the running script. When
  the output never came, they appear once the next turn starts.
- **`indexRevision` 2** — Codex rollouts are read again once.

## Approach

1. `codex/file-changes.ts` turns a `FileChange` item into the files of a patch.
2. `parseRollout` collects them per call and adds the edits after the call, and their results
   after its output.
3. The unified diff parser of opencode moves to `connectors/unified-diff.ts` for both.

## Testing

Integration tests: a script without `;`, with a second call, with two patches, in the background,
failed and declined patches, and a fork that copies the calls with and without the records.

## Risks / open questions

- A static patch with a relative path keeps it, so a file that is also edited by an absolute path
  is listed twice. This was so before.
