# 0121 — Optimize skill and per-harness insights

- **Status:** done <!-- proposed | in-progress | done | superseded | abandoned -->
- **Date:** 2026-12-12
- **PR:** [#175](https://github.com/vladar107/claudescope/pull/175)

## Context

The `history` skill answers questions about past work. It never says how the
user could run their harness better, although the index already holds the
evidence: tool errors, tool/skill/subagent call counts, cost per model,
context size, compactions, interrupts, and the installed skills, subagents,
MCP servers and hooks with their usage.

The Analytics page shows these as raw aggregates (errors, tools, skills,
efficiency, agents, impact). Nothing turns them into "change X in file Y,
because of Z".

Recommendations only make sense per harness: each one keeps its config in a
different place (CLAUDE.md vs AGENTS.md, `settings.json` vs `config.toml`),
records different signals, and has different levers (hooks, permission
allowlists, approval policy, subagent models). A finding that mixes agents
can't name the file to change.

## Goal

`claudescope insights --agent <harness>` returns ranked, evidence-backed
findings for one harness. A new `optimize` skill runs it for the harness it
is running in and produces a report: each finding with its evidence, an
estimated saving, and the exact proposed edit. The user decides what to apply;
the skill applies nothing.

Every supported harness is covered: Claude Code, Codex, pi, opencode,
Copilot CLI, Antigravity, Grok, Junie, FreeHand. A detector a format can't
feed is reported as unavailable for that harness.

## Decisions

- **Insights are per harness, never cross-agent.** `agent` is required on the
  route, CLI and MCP tool. Rejected: a corpus-wide list, because a finding
  must name one config target.
- **Detectors are deterministic SQL on the server; judgement stays in the
  skill.** Counting repeated errors or unused skills is exact and cheap in
  DuckDB. Fuzzy patterns (user corrections, repeated workflows) need reading
  text, so the skill samples a few sessions through `search` /
  `session --redact` and classifies them itself. The server gets no LLM
  dependency.
- **Support is declared, not inferred.** Each detector lists the signals it
  needs, and availability is derived from the existing capability tables
  (`TOOL_ERROR_SIGNAL`, `SKILL_INVOCATION_SIGNAL`, `COMPACTION_SIGNAL`,
  `INTERRUPT_SIGNAL`, …) plus which extension hooks the connector
  implements. Only signals with no table yet get one: `REFUSAL_SIGNAL` and
  `MCP_INVOCATION_SIGNAL`, each paired with a connector hook
  (`refusalKindSql`, `mcpToolPrefix`) and a conformance test walking the
  registry. An unsupported detector is reported as "not available for
  <agent>", never as "no findings".
- **Config targets come from a connector hook.** A new required
  `harnessConfig()` on `AgentConnector` names the files a finding points at
  (global and project instructions, settings, skills dir, hooks), so
  `data/insights/` stays free of agent ids (`architecture-rules.test.ts`).
- **Report only.** The skill drafts each edit as text in the report and
  stops. No writes to agent config, consistent with the read-only rule.
- **No stored "applied" state.** Each finding carries its weekly occurrence
  series, so a fix shows up as a drop on the next run without Claudescope
  tracking what the user changed.
- **Analytics page gets an Insights section** fed by the same route, filtered
  by agent. No new top-level page.

## Detectors (first cut)

| Detector | Evidence | Proposed change |
| --- | --- | --- |
| `repeated-tool-error` | Same normalized error line across ≥ N sessions (last error/exception line of a failed result) | Instructions gotcha, or a pre-tool hook that blocks the call |
| `unused-skill` | Skill installed, 0 loads in the window | Remove it; its description costs context every session |
| `unused-subagent` | Subagent defined, 0 spawns in the window | Remove it |
| `unused-mcp` | MCP server configured, 0 calls to its tools | Disable it; its tool schemas cost context every session |
| `context-pressure` | Compactions per session, context size vs model window | Trim instructions / MCP tool set, split sessions |
| `model-fit` | The most expensive model's spend on sessions that changed no files, re-priced at the cheapest model the harness already uses | Cheaper model, or a cheaper subagent where the harness has them |
| `denied-calls` | Calls refused by the user, a permission rule, a safety check or auto mode's classifier, grouped by who refused and the refused call's tool | Allow rule, or an instructions rule naming the alternative |
| `interrupts` | Interrupts grouped by the tool that was running (a refusal's own interrupt marker counts under `denied-calls`) | Instructions rule for what got interrupted |

`skill-bypass` (calls in a skill's domain while the skill was never loaded)
was dropped: matching a call to a skill's "domain" needs judgement, so it
can't be deterministic SQL. The skill's repeated-workflow check covers the
useful half.

Availability per harness as shipped (`d.unavailable(connector)`):

| Detector | Claude Code | Codex | pi | opencode | Copilot | Antigravity | Grok | Junie | FreeHand |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `repeated-tool-error` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | — | ✓ |
| `denied-calls` | ✓ | — ⁵ | — | — ⁵ | ✓ ⁷ | — ⁵ | — | — | — |
| `interrupts` | ✓ | — | — | — | — | — | — | — | ✓ |
| `context-pressure` | ✓ | ✓ | ✓ | ✓ ¹ | ✓ ² | ✓ | — | — | ✓ |
| `model-fit` | ✓ | ✓ | ✓ | ✓ | ✓ ³ | ✓ ⁴ | ✓ | ✓ | ✓ |
| `unused-skill` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| `unused-subagent` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | — | — |
| `unused-mcp` | ✓ | — ⁶ | — | ✓ | — ⁶ | — | — | — | — ⁶ |

`—` = the format has no signal, Claudescope doesn't read the definitions
(Grok and FreeHand subagents, pi and Antigravity MCP config), or the signal
isn't projected yet. ¹ context size only, no compaction marker.
² compactions only, usage is session-level. ³ costs only sessions with a
`session.shutdown`. ⁴ CLI transcripts only; desktop ones may carry no
tokens. ⁵ opencode drops the refusal text its `state.error` carries,
Antigravity's refusal texts are in the binary but in no transcript seen so
far, and Codex's guardian rejections aren't projected as failed results
(follow-up); pi and FreeHand don't ask before a call. ⁷ one projected
text for every `denied-*` kind, so the user's "no" and a rule's read the
same. ⁶ the format records
the MCP server behind a call (Codex `mcp__<server>` namespace, Copilot
`mcpServerName`, FreeHand `freehand mcp call <server>`), but it isn't
projected into `tool_names` yet (follow-up).

Config targets per harness (`harnessConfig()`), checked against each
harness's docs and the paths the memory and extension hooks already read:

| Harness | Instructions | Settings / permissions | Extensions |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/CLAUDE.md`, `<repo>/CLAUDE.md` | `settings.json`, `<repo>/.claude/settings.json` (permissions, hooks) | skills, agents, `~/.claude.json` (mcpServers) |
| Codex | `~/.codex/AGENTS.md`, `<repo>/AGENTS.md` | `config.toml` (approval_policy, sandbox_mode) | `hooks.json`, skills, agents, `config.toml` (mcp_servers) |
| pi | `~/.pi/agent/AGENTS.md`, `<repo>/AGENTS.md` | none: pi doesn't ask before a call | extensions (hooks), skills, agents |
| opencode | `~/.config/opencode/AGENTS.md`, `<repo>/AGENTS.md` | `opencode.json`, `<repo>/opencode.json` (permission) | skills, agents, `opencode.json` (mcp) |
| Copilot | `~/.copilot/copilot-instructions.md`, `<repo>/.github/copilot-instructions.md` | `permissions-config.json` (tool_approvals) | `hooks/`, `<repo>/.github/hooks`, skills, agents, `mcp-config.json` |
| Antigravity | `~/.gemini/GEMINI.md`, `config/rules`, `<repo>/AGENTS.md` | `antigravity-cli/settings.json` (permissions) | `config/hooks.json`, `<repo>/.agents/hooks.json`, skills, agents |
| Grok | `~/.grok/AGENTS.md`, `<repo>/AGENTS.md` | `config.toml`, `<repo>/.grok/config.toml` (`[permission]`) | hooks, skills, `config.toml` (`[mcp_servers]`) |
| Junie | `~/.junie/AGENTS.md`, `<repo>/.junie/AGENTS.md` | `allowlist.json` (rules) | `config.json` (hooks), skills, agents, `mcp/mcp.json` |
| FreeHand | `~/.freehand/AGENTS.md`, `<repo>/AGENTS.md` | none: blocks go through hooks | `config.json` (hooks, mcpServers), skills |

Skill-side (LLM judgement over a sample, same report):

- **Repeated corrections:** user turns that reverse the agent's last action;
  proposes feedback rules.
- **Repeated workflows:** similar opening prompts across sessions; proposes a
  new skill or command.

Both read user turns only, so they work for every harness (Junie included,
though its transcripts carry no assistant prose).

## Approach

1. Shared types: `InsightFinding` (`detector`, `severity`, `title`,
   `evidence[]` with session ids and message uuids, `weekly[]`,
   `estimatedSavings` tokens/cost when computable, `targets[]` config kind +
   path) and `InsightsResponse` with every detector's status; a shared
   `insightsToMarkdown` renderer for the CLI, MCP and web.
2. Classify every harness against real and fixture transcripts; add
   `REFUSAL_SIGNAL` and `MCP_INVOCATION_SIGNAL` to `agent-capabilities.ts`
   with conformance tests; `harnessConfig()` on all nine connectors.
3. `data/insights/` with one module per detector, thresholds as constants,
   `GET /api/analytics/insights?agent=&project=&machine=&from=&to=`. Reuse
   `toolCallRowsSql` and the `usage_canonical` rule from
   `analytics-metrics.ts`.
4. CLI `claudescope insights` (lazy-imported, `--json`), MCP tool
   `get_insights`.
5. `plugins/claudescope/skills/optimize/SKILL.md`: detect the running harness,
   run `insights` for the last 30 days (project-scoped when inside a repo plus
   global), sample sessions for the two judgement detectors, write the report.
6. Analytics page: Insights section with agent filter.
7. Signals a format turns out to lack stay unavailable; a signal a format has
   but the normalizer doesn't project yet becomes a Kaneo `planned` card.

## Files affected

- `packages/shared/src/api.ts`, `insights-markdown.ts` — insight types and the shared renderer.
- `packages/server/src/connectors/types.ts`, every `connectors/<agent>/` — `harnessConfig()`; `mcpToolPrefix` (Claude Code, opencode) and `refusalKindSql` (Claude Code, Copilot).
- `packages/server/src/data/agent-capabilities.ts` — `REFUSAL_SIGNAL`, `MCP_INVOCATION_SIGNAL`.
- `packages/server/src/data/insights/*` — detectors; `skills.ts` / `subagents.ts` usage takes a session filter; `pricing.ts` `ratesFor`.
- `packages/server/src/routes/analytics-insights.ts`, `routes/index.ts` — route.
- `packages/server/src/cli.ts`, MCP server — `insights` command and tool.
- `packages/web/src/pages/analytics/` — Insights section.
- `plugins/claudescope/skills/optimize/SKILL.md` — the skill.

## Testing

- Integration tests per detector on synthetic fixtures, focused on the edges:
  fork copies not double-counting, errors differing only in paths/pids
  collapsing to one finding, thresholds, an unsupported harness returning
  `unavailable` rather than empty.
- Fitness tests: every connector is classified in the two new signal tables
  and implements `harnessConfig()`; one test walks every (detector, harness)
  pair and checks it returns findings or `unavailable`, never a silent empty
  list for an unsupported pair; extend `machine-filter` coverage to the new
  route.
- Run the skill against the real index and review the report by hand.

## Risks / open questions

- **Noise.** Thresholds (min sessions, min occurrences) need tuning on real
  data before the report is trustworthy.
- **Error normalization.** Collapsing error lines that differ only by paths,
  line numbers or ids is the core of `repeated-tool-error`; too loose merges
  unrelated errors.
- **Overfitting.** A rule proposed from one bad week can be wrong; the weekly
  series in each finding is there so the user can judge.
- **Privacy.** Evidence uses redacted snippets; the report enters the agent's
  context.
- **Unprojected signals.** Refusals (opencode, Codex guardian) and MCP
  server attribution (Codex, Copilot, FreeHand; Grok unverified) exist in
  the formats but not in the index yet; they ship unavailable, with
  follow-ups.
- **Config paths** come from each harness's docs; a wrong path makes a
  proposed edit point at the wrong file, so `harnessConfig()` lists only
  documented paths, and the conformance test pins them under the
  configured home.
