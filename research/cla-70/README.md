# CLA-70 research scripts

One-off scripts behind the numbers in `docs/plans/0145-oom-refresh-cpu-and-rewrite.md`.
They are not part of the product and are not for merging. Run them from the
repository root with `npx tsx`. `<corpus>` is a directory with `projects/`, a copy of
the transcripts, and `home/`, its own state directory. `<tree>` is the repository root.

| Script | What it prints |
| --- | --- |
| `load-profile.ts <corpus> <sessionId> [repeat]` | Time and memory of each phase of one session load. `STAGES=1` adds the stages of reading. |
| `route-wait.ts <tree> <corpus> <growFile> [steps] [lines]` | How long two routes take on an idle server and during refreshes. Uses `probe.mjs`. |
| `noop-pass.ts <tree> <corpus> [passes]` | Cost of a refresh pass that finds nothing changed. |
| `verify-load.ts <tree> <main transcript without .jsonl>` | A hash of what `loadSession` returns. |
| `answer-hash.ts <tree> <corpus> <sessionId> [query]` | A hash of the session route's answer with sorted keys. |
| `index-hash.ts <tree> <index.duckdb>` | A hash of every column of the index tables. |
| `make-huge.ts <tree> <projectsDir>` | Writes the synthetic 4.8 GB session. |
| `shape.py <files>` | How many bytes of a transcript are base64 and `toolUseResult`. |
| `main-only.ts <tree> <main transcript without .jsonl>` | Time of loading a session with and without its subagent files. |

`filters/` holds the same filter in Go, Rust and Node: it copies JSONL files to
stdout and empties every long base64 `data` value. `PROTO_HELPER=<executable>` makes
the Claude Code reader read through one of them. `parse/` holds a program in the
same three languages that parses every line of JSONL files into a generic value.

The prototype flags are `PROTO_BYTECUT`, `PROTO_SKIP`, `PROTO_LOAD_SHARE`, `PROTO_LOAD_LIMIT=<n>`,
`PROTO_STREAM`, `PROTO_ONESCAN`, `PROTO_TAIL`, `PROTO_SCOPED` and `PROTO_EDITS`.
