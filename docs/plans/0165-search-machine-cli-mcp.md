# 0165 — Search: machine filter in the CLI and MCP

- **Status:** done
- **Date:** 2026-12-31
- **PR:** [#261](https://github.com/vladar107/claudescope/pull/261)

## Context

`GET /api/search` takes a `machine` filter since
[plan 0109](./0109-sync-machine-on-search.md), which left the CLI and the MCP
tool for a follow-up. `sessions`, `analytics`, `insights`, `corrections` and
`digest` already take `--machine`.

## Goal

`claudescope search --machine <id|name>` and a `machine` input on
`search_transcripts` keep one machine's hits, resolved as in the other commands.

## Decisions

- **Same resolution as the other commands.** An unknown or ambiguous name is an
  error that lists the known machines. In the MCP tool a blank value is no filter.
- **Memory belongs to this machine**, as the API already treats it: memory is not
  synced, so another machine's filter returns no memory hits. Rejected: ignoring
  the filter for memory, which would show this machine's facts as another's.
- **The text output says that memory was skipped** when the scope includes memory
  and the filter names another machine. Otherwise "No matches." reads as "that
  machine's memory holds nothing". `--json` stays the raw API response.
- **The note stands outside the frame of recorded text** in the MCP tool and names
  no machine, because machine names are synced data.
- **An unfiltered search does not ask for the machine list**, so it costs no extra
  request.

## Files affected

- `packages/server/src/agent/query.ts`: `machine` in `querySearch`, the note.
- `packages/server/src/agent/mcp.ts`: the `machine` input.
- `packages/server/src/cli.ts`: the flag and the help.
- `docs/agent-access.md`, `docs/cli.md`, `docs/sync.md`.

## Testing

`machine-filter-cli-mcp.integration.test.ts` indexes a local machine and a mirror:
both search modes narrow by name and id, an unknown name fails, and memory hits and
the note follow the scope and the machine.
