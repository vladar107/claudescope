/**
 * What each agent's source format can and cannot tell us — properties of the
 * CONNECTOR, not of the data (see the per-connector gotchas in CLAUDE.md).
 * Consulted wherever a metric must read "unavailable" rather than 0 for an
 * agent that never records it.
 */

import type { AgentMessageSignal, AgentUsageGranularity } from '@claudescope/shared';

/**
 * The agent a row with no recorded `connector_id` belongs to. Claude Code was
 * the only source before the column existed, so a legacy/NULL id is its row —
 * a fallback for stored data, never a guess about an unknown agent.
 */
export const DEFAULT_CONNECTOR_ID = 'claude-code';

/**
 * How each agent records token usage:
 * - copilot: tokens live only in `session.shutdown`, attached to the last
 *   assistant row — session totals are real, per-response ratios are not, and
 *   crashed/still-running sessions (no shutdown) carry no usage at all.
 * - antigravity: per response from the CLI's `PLANNER_RESPONSE` records; a
 *   transcript without token fields (desktop) indexes at zero, not n/a.
 * Unknown connectors default to per-response (the canonical event contract
 * carries per-event tokens).
 */
const USAGE_GRANULARITY: Record<string, AgentUsageGranularity> = {
  'claude-code': 'per-response',
  codex: 'per-response',
  pi: 'per-response',
  opencode: 'per-response',
  junie: 'per-response',
  copilot: 'session-level',
  antigravity: 'per-response',
  grok: 'per-response',
  freehand: 'per-response',
};

export function usageGranularity(connectorId: string): AgentUsageGranularity {
  return USAGE_GRANULARITY[connectorId] ?? 'per-response';
}

/**
 * Agents whose assistant rows carry ONE prompt's usage, so a row's
 * `input + cache read + cache write` is a context size. Not the same thing as
 * per-response granularity: Junie sums every LLM call of an agentic loop into
 * the turn's single row, and Grok attaches one `turn_completed` total per user
 * turn — real totals, but a "context" read from them would be a fabrication
 * (a long Junie turn exceeds any model's window). Antigravity qualifies: each
 * `PLANNER_RESPONSE` is one model call, and so is each FreeHand `model_call`
 * (its compaction summary requests are usage-only sidechain rows, never read
 * as a context). Unknown connectors are NOT assumed to qualify: a wrong
 * absence is a missing figure, a wrong presence is a wrong one.
 */
const PROMPT_SIZED_USAGE = new Set(['claude-code', 'codex', 'pi', 'opencode', 'antigravity', 'freehand']);

export function hasPromptSizedUsage(connectorId: string): boolean {
  return PROMPT_SIZED_USAGE.has(connectorId);
}

export function connectorsWithPromptSizedUsage(): string[] {
  return [...PROMPT_SIZED_USAGE];
}

/**
 * Agents whose format records a context-compaction marker: Claude Code
 * (`system`/`compact_boundary`, or the 2025 `isCompactSummary` user turn),
 * Codex (`compacted` rollout record), pi (`compaction` entry), Copilot
 * (`session.context_changed` with reason `compaction`), Antigravity (a `CHECKPOINT`
 * record whose content starts "# Resuming from a compaction"), FreeHand (a `compaction`
 * journal record, or a `transcript_edit` the person made between turns that shrank the
 * context; the model's own routine mid-turn edits are not counted). For every other agent
 * a compaction count of 0 means "unknown", so the API omits it.
 */
const COMPACTION_SIGNAL = new Set(['claude-code', 'codex', 'pi', 'copilot', 'antigravity', 'freehand']);

export function hasCompactionSignal(connectorId: string): boolean {
  return COMPACTION_SIGNAL.has(connectorId);
}

export function connectorsWithCompactionSignal(): string[] {
  return [...COMPACTION_SIGNAL];
}

/**
 * Agents whose format marks a tool call as FAILED, so `events.tool_error_count`
 * carries a real number: Claude Code (`tool_result.is_error`, derived in SQL),
 * Codex (`is_error` plus the exec/custom envelope's exit code), pi
 * (`toolResult.isError`), opencode (`state.status === 'error'`), Copilot
 * (`tool.execution_complete.success === false`), Antigravity (a CLI `GENERIC`
 * result with status `ERROR` or an `error` field), FreeHand (a bash `tool_result`
 * with a non-zero exit code or killed, or a `tool_error`). Junie's "modified: path"
 * result strings and Grok's bare `tool_result` bodies carry no such flag —
 * their normalizers emit NULL so analytics reads "unavailable" rather than a
 * fabricated 0.
 */
const TOOL_ERROR_SIGNAL = new Set([
  'claude-code', 'codex', 'pi', 'opencode', 'copilot', 'antigravity', 'freehand',
]);

/** The other side of {@link TOOL_ERROR_SIGNAL} — every remaining connector must
 *  be listed here, so adding an agent forces a deliberate classification
 *  (enforced by `connector-error-signal.test.ts`). */
const NO_TOOL_ERROR_SIGNAL = new Set(['junie', 'grok']);

export function hasToolErrorSignal(connectorId: string): boolean {
  return TOOL_ERROR_SIGNAL.has(connectorId);
}

export function connectorsWithToolErrorSignal(): string[] {
  return [...TOOL_ERROR_SIGNAL];
}

export function connectorsWithoutToolErrorSignal(): string[] {
  return [...NO_TOOL_ERROR_SIGNAL];
}

/**
 * Agents whose format records a user interrupt: Claude Code writes the
 * `[Request interrupted by user…]` marker as the user message's text; FreeHand
 * journals an `interrupt` record, which its normalizer turns into the same
 * marker. No other source persists the event at all, so their interrupt count
 * is `null` ("unavailable"), never the 0 a marker search would produce.
 */
const INTERRUPT_SIGNAL = new Set(['claude-code', 'freehand']);

/** The other side of {@link INTERRUPT_SIGNAL} — every remaining connector must
 *  be listed here (enforced by `connector-interrupt-signal.test.ts`). */
const NO_INTERRUPT_SIGNAL = new Set(['codex', 'junie', 'pi', 'opencode', 'copilot', 'antigravity', 'grok']);

export function hasInterruptSignal(connectorId: string): boolean {
  return INTERRUPT_SIGNAL.has(connectorId);
}

export function connectorsWithInterruptSignal(): string[] {
  return [...INTERRUPT_SIGNAL];
}

export function connectorsWithoutInterruptSignal(): string[] {
  return [...NO_INTERRUPT_SIGNAL];
}

/** Prefix of the user-message text Claude Code stores on an interrupt (both
 *  variants: `…by user]` and `…by user for tool use]`). */
export const INTERRUPT_PREFIX = '[Request interrupted by user';

/**
 * Agents whose assembled thread tail says what the session is doing right now:
 * it ends in assistant prose, a tool call or a user prompt. Junie's UI-event
 * stream has no assistant prose, so a tail read from it would be a fabricated
 * `tool`/`working`; its live state is `unknown`.
 */
const LIVE_STATE_SIGNAL = new Set([
  'claude-code', 'codex', 'pi', 'opencode', 'copilot', 'antigravity', 'grok', 'freehand',
]);

/** The other side of {@link LIVE_STATE_SIGNAL} (enforced by `connector-live-signal.test.ts`). */
const NO_LIVE_STATE_SIGNAL = new Set(['junie']);

export function hasLiveStateSignal(connectorId: string): boolean {
  return LIVE_STATE_SIGNAL.has(connectorId);
}

export function connectorsWithLiveStateSignal(): string[] {
  return [...LIVE_STATE_SIGNAL];
}

export function connectorsWithoutLiveStateSignal(): string[] {
  return [...NO_LIVE_STATE_SIGNAL];
}

/**
 * What an agent's transcripts record about messages between agents:
 * `mid-run` — spawn, report AND messages sent while a subagent runs (Claude
 * Code's SendMessage / task notifications, Codex's send_message / wait_agent);
 * `spawn-result` — only the spawn call and its result; `none` — no linkage at
 * all (Junie, and FreeHand, whose delegation is a plain `freehand -p` command).
 * Enforced by `connector-live-signal.test.ts`.
 */
const MID_RUN_MESSAGE_SIGNAL = new Set(['claude-code', 'codex']);
const SPAWN_RESULT_MESSAGE_SIGNAL = new Set(['pi', 'opencode', 'copilot', 'antigravity', 'grok']);
const NO_MESSAGE_SIGNAL = new Set(['junie', 'freehand']);

export function agentMessageSignal(connectorId: string): AgentMessageSignal {
  if (MID_RUN_MESSAGE_SIGNAL.has(connectorId)) return 'mid-run';
  if (NO_MESSAGE_SIGNAL.has(connectorId)) return 'none';
  return 'spawn-result';
}

export function connectorsWithAgentMessageSignal(signal: AgentMessageSignal): string[] {
  const set =
    signal === 'mid-run'
      ? MID_RUN_MESSAGE_SIGNAL
      : signal === 'none'
        ? NO_MESSAGE_SIGNAL
        : SPAWN_RESULT_MESSAGE_SIGNAL;
  return [...set];
}

/**
 * Agents whose format writes an explicit end-of-session marker, surfaced as
 * `SessionData.endedAt`. Only Copilot (`session.shutdown`); every other format
 * just stops growing, so "running" can't be told from "finished". (FreeHand's
 * `finish` record ends headless runs only, so it is not a session-end signal.)
 */
const SESSION_END_SIGNAL = new Set(['copilot']);

/** The other side of {@link SESSION_END_SIGNAL} (enforced by `connector-live-signal.test.ts`). */
const NO_SESSION_END_SIGNAL = new Set([
  'claude-code', 'codex', 'pi', 'opencode', 'junie', 'antigravity', 'grok', 'freehand',
]);

export function hasSessionEndSignal(connectorId: string): boolean {
  return SESSION_END_SIGNAL.has(connectorId);
}

export function connectorsWithSessionEndSignal(): string[] {
  return [...SESSION_END_SIGNAL];
}

export function connectorsWithoutSessionEndSignal(): string[] {
  return [...NO_SESSION_END_SIGNAL];
}

/**
 * Agents whose transcripts link a subagent run back to the session that spawned
 * it. Junie delegates by running `junie …` as a plain terminal command, so its
 * children are independent sessions with zero ID linkage (see CLAUDE.md) — a
 * subagent share derived for it would report 0 delegation, not "unknown".
 * FreeHand is the same: no subagent tool by design, and a `freehand -p` child
 * records no parent.
 * Unknown connectors are assumed to have linkage: that is the canonical shape.
 */
const NO_SUBAGENT_LINKAGE = new Set(['junie', 'freehand']);

export function hasSubagentLinkage(connectorId: string): boolean {
  return !NO_SUBAGENT_LINKAGE.has(connectorId);
}

/**
 * Agents whose transcripts record a skill load, so `events.skill_names`
 * carries real names. Two shapes, both deterministic: a native call (Claude
 * Code's `Skill` tool, Grok's and opencode's `skill` tool, Junie's `toolType:
 * Skill` block) or a read of the skill's `…/skills/<name>/SKILL.md` — how Codex,
 * pi, Copilot and Antigravity load one (`connectors/skill-names.ts`). Every
 * connector must sit in exactly one of the two sets
 * (`connector-skill-signal.test.ts`); a future agent whose format records
 * neither goes in the second, and its skills carry an ABSENT usage, never 0.
 */
const SKILL_INVOCATION_SIGNAL = new Set([
  'claude-code',
  'codex',
  'junie',
  'pi',
  'opencode',
  'copilot',
  'antigravity',
  'grok',
  'freehand',
]);
const NO_SKILL_INVOCATION_SIGNAL = new Set<string>([]);

export function hasSkillInvocationSignal(connectorId: string): boolean {
  return SKILL_INVOCATION_SIGNAL.has(connectorId);
}

export function connectorsWithSkillInvocationSignal(): string[] {
  return [...SKILL_INVOCATION_SIGNAL];
}

export function connectorsWithoutSkillInvocationSignal(): string[] {
  return [...NO_SKILL_INVOCATION_SIGNAL];
}

/**
 * How an agent's skill usage is counted when it is not a native call — the
 * caveat behind the figure (see {@link hasSkillInvocationSignal}). A read of
 * the skill's SKILL.md is the load, so re-reading it in chunks or opening it
 * from a shell to edit it counts too; pi's single-file `skills/<name>.md`
 * layout has no SKILL.md to recognise, so those never count.
 */
const READ_NOTE = (agent: string, verb: string): string =>
  `Counted as calls that ${verb} a skill's SKILL.md path — how ${agent} loads a skill. Re-reading or editing the file from a shell counts too.`;
const SKILL_USAGE_NOTES: Record<string, string> = {
  codex: READ_NOTE('Codex', 'read'),
  pi: `${READ_NOTE('pi', 'read')} Single-file skills (skills/<name>.md) are not counted.`,
  copilot: READ_NOTE('Copilot', 'view'),
  antigravity: READ_NOTE('Antigravity', 'view'),
  freehand: READ_NOTE('FreeHand', 'read'),
};

export function skillUsageAvailabilityNote(connectorId: string): string | undefined {
  return SKILL_USAGE_NOTES[connectorId];
}

/**
 * Agents whose transcripts name the subagent a spawn delegates to, so
 * `events.subagent_names` carries real names: each maps its native spawn onto
 * a canonical `Task`/`Agent` with `input.subagent_type`
 * (`connectors/subagent-names.ts`; pi's batch `subagent` calls are read in its
 * normalizer). Junie's `spawn_subagent` never reaches `events.jsonl`, so its
 * subagents carry an ABSENT usage, never 0. Separate from
 * {@link hasSubagentLinkage}: that is about nesting a child run, this about
 * naming the agent. Every connector must sit in exactly one of the two sets
 * (`connector-subagent-signal.test.ts`).
 */
const SUBAGENT_INVOCATION_SIGNAL = new Set([
  'claude-code',
  'codex',
  'pi',
  'opencode',
  'copilot',
  'antigravity',
  'grok',
]);
const NO_SUBAGENT_INVOCATION_SIGNAL = new Set(['junie', 'freehand']);

export function hasSubagentInvocationSignal(connectorId: string): boolean {
  return SUBAGENT_INVOCATION_SIGNAL.has(connectorId);
}

export function connectorsWithSubagentInvocationSignal(): string[] {
  return [...SUBAGENT_INVOCATION_SIGNAL];
}

export function connectorsWithoutSubagentInvocationSignal(): string[] {
  return [...NO_SUBAGENT_INVOCATION_SIGNAL];
}

/**
 * Agents whose transcripts record the client a session was started from, so
 * `sessions.surface` carries a real value: Claude Code stamps `entrypoint`
 * (`cli`, `claude-desktop`, `claude-vscode`, `sdk-*`) on message rows. Every
 * other agent reports the surface ABSENT, never a guessed `cli`. Every
 * connector must sit in exactly one of the two sets, and only the first may
 * project a non-NULL `events.entrypoint` (`connector-surface-signal.test.ts`).
 */
const SURFACE_SIGNAL = new Set(['claude-code']);
const NO_SURFACE_SIGNAL = new Set([
  'codex',
  'junie',
  'pi',
  'opencode',
  'copilot',
  'antigravity',
  'grok',
  'freehand',
]);

export function hasSurfaceSignal(connectorId: string): boolean {
  return SURFACE_SIGNAL.has(connectorId);
}

export function connectorsWithSurfaceSignal(): string[] {
  return [...SURFACE_SIGNAL];
}

export function connectorsWithoutSurfaceSignal(): string[] {
  return [...NO_SURFACE_SIGNAL];
}

/**
 * Agents whose transcripts sync between machines: the indexer reads each of
 * their roots again under `mirror/<machineId>/<agentId>/<rootName>/`. opencode
 * keeps every session in one shared SQLite DB, which has no per-session files
 * to mirror. Every connector must sit in exactly one of the two sets
 * (`mirror-roots.integration.test.ts`); an unknown one is not synced, so no
 * mirror dir is ever handed to a connector that was not built for it.
 */
const SYNC_SUPPORT = new Set(['claude-code', 'codex', 'junie', 'pi', 'copilot', 'antigravity', 'grok', 'freehand']);
const NO_SYNC_SUPPORT = new Set(['opencode']);

export function supportsSync(connectorId: string): boolean {
  return SYNC_SUPPORT.has(connectorId);
}

export function connectorsWithSync(): string[] {
  return [...SYNC_SUPPORT];
}

export function connectorsWithoutSync(): string[] {
  return [...NO_SYNC_SUPPORT];
}

/** Why an agent's subagent usage is unavailable (see {@link hasSubagentInvocationSignal}). */
const SUBAGENT_USAGE_NOTES: Record<string, string> = {
  junie: "Junie's transcripts don't record which subagent it delegated to, so subagent usage is unavailable.",
  freehand: 'FreeHand has no subagent tool: it delegates by running `freehand -p` as a shell command, so subagent usage is unavailable.',
};

export function subagentUsageAvailabilityNote(connectorId: string): string | undefined {
  return SUBAGENT_USAGE_NOTES[connectorId];
}

/**
 * Why an agent's usage figures read n/a (or skewed) on the agent comparison —
 * the human sentence behind {@link usageGranularity} and the nulls around it.
 * A property of the source format, so it lives here rather than in the route.
 */
const USAGE_AVAILABILITY_NOTES: Record<string, string> = {
  copilot:
    'Copilot records usage once per session (at shutdown), so per-response ratios are unavailable; crashed or still-running sessions carry no usage.',
  antigravity:
    "Antigravity tokens are recorded by the CLI only (desktop transcripts may carry none and read as zero), and a compaction's own model call is not counted.",
  junie: 'Junie delegates via plain terminal commands, so subagent usage is invisible.',
  grok: 'Grok records usage once per user turn (in updates.jsonl); a session whose updates file is missing or truncated reports zero tokens.',
};

export function usageAvailabilityNote(connectorId: string): string | undefined {
  return USAGE_AVAILABILITY_NOTES[connectorId];
}

/** The same, for the error/interrupt signals (see {@link hasToolErrorSignal}). */
const ERROR_AVAILABILITY_NOTES: Record<string, string> = {
  junie: 'Junie tool results are plain strings — the format has no error signal.',
  antigravity:
    'Antigravity desktop result records (file views, directory listings, code actions) carry no error signal, so only failures reported by a generic tool result are counted.',
  copilot: 'Copilot counts permission-denied calls as errors.',
  freehand:
    'FreeHand counts a command that exited non-zero or timed out. Calls it refused before running (invalid arguments, a hook block) and cancelled commands record no result, so they are not counted.',
};

export function errorAvailabilityNote(connectorId: string): string | undefined {
  return ERROR_AVAILABILITY_NOTES[connectorId];
}

/**
 * Agents whose transcripts name the MCP server behind a tool call, in a shape
 * the connector's `mcpToolPrefix` hook can match to a configured server:
 * Claude Code (`mcp__<server>__<tool>`), opencode (`<server>_<tool>`), and
 * Codex, Copilot and FreeHand, whose normalizers project the server they record
 * as `mcp__<server>__<tool>` (`mcpToolName`). Junie records no server; pi has
 * no MCP config; Antigravity's and Grok's call shapes are unverified. Those
 * report unused MCP servers as unavailable, never as "all unused"
 * (`connector-mcp-signal.test.ts`).
 */
const MCP_INVOCATION_SIGNAL = new Set(['claude-code', 'opencode', 'codex', 'copilot', 'freehand']);
const NO_MCP_INVOCATION_SIGNAL = new Set(['pi', 'antigravity', 'grok', 'junie']);

export function hasMcpInvocationSignal(connectorId: string): boolean {
  return MCP_INVOCATION_SIGNAL.has(connectorId);
}

export function connectorsWithMcpInvocationSignal(): string[] {
  return [...MCP_INVOCATION_SIGNAL];
}

export function connectorsWithoutMcpInvocationSignal(): string[] {
  return [...NO_MCP_INVOCATION_SIGNAL];
}

/**
 * Agents whose transcripts record a refused tool call (by the user, a
 * permission rule or an automatic check) in a shape the connector's
 * `refusalKindSql` recognises. Claude Code and opencode write fixed texts as
 * the failed result; Copilot's normalizer projects each denial kind to one;
 * Codex answers a refused call with its refusal text, which its normalizer
 * flags as a failure. Antigravity has refusal texts no transcript has shown
 * yet; pi and FreeHand don't ask before a call, and Grok and Junie record no
 * failure at all. `connector-harness-config.test.ts` keeps the table and the
 * hook in step.
 */
const REFUSAL_SIGNAL = new Set(['claude-code', 'copilot', 'opencode', 'codex']);
const NO_REFUSAL_SIGNAL = new Set(['pi', 'antigravity', 'grok', 'junie', 'freehand']);

export function hasRefusalSignal(connectorId: string): boolean {
  return REFUSAL_SIGNAL.has(connectorId);
}

export function connectorsWithRefusalSignal(): string[] {
  return [...REFUSAL_SIGNAL];
}

export function connectorsWithoutRefusalSignal(): string[] {
  return [...NO_REFUSAL_SIGNAL];
}
