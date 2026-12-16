import type { AgentMessageSignal, AgentUsageGranularity } from '@claudescope/shared';

export const DEFAULT_CONNECTOR_ID = 'claude-code';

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

const PROMPT_SIZED_USAGE = new Set(['claude-code', 'codex', 'pi', 'opencode', 'antigravity', 'freehand']);

export function hasPromptSizedUsage(connectorId: string): boolean {
  return PROMPT_SIZED_USAGE.has(connectorId);
}

export function connectorsWithPromptSizedUsage(): string[] {
  return [...PROMPT_SIZED_USAGE];
}

const COMPACTION_SIGNAL = new Set(['claude-code', 'codex', 'pi', 'copilot', 'antigravity', 'freehand']);

export function hasCompactionSignal(connectorId: string): boolean {
  return COMPACTION_SIGNAL.has(connectorId);
}

export function connectorsWithCompactionSignal(): string[] {
  return [...COMPACTION_SIGNAL];
}

const TOOL_ERROR_SIGNAL = new Set([
  'claude-code', 'codex', 'pi', 'opencode', 'copilot', 'antigravity', 'freehand',
]);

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

const INTERRUPT_SIGNAL = new Set(['claude-code', 'freehand']);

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

export const INTERRUPT_PREFIX = '[Request interrupted by user';

const LIVE_STATE_SIGNAL = new Set([
  'claude-code', 'codex', 'pi', 'opencode', 'copilot', 'antigravity', 'grok', 'freehand',
]);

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

const SESSION_END_SIGNAL = new Set(['copilot']);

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

const NO_SUBAGENT_LINKAGE = new Set(['junie', 'freehand']);

export function hasSubagentLinkage(connectorId: string): boolean {
  return !NO_SUBAGENT_LINKAGE.has(connectorId);
}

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

const SUBAGENT_USAGE_NOTES: Record<string, string> = {
  junie: "Junie's transcripts don't record which subagent it delegated to, so subagent usage is unavailable.",
  freehand: 'FreeHand has no subagent tool: it delegates by running `freehand -p` as a shell command, so subagent usage is unavailable.',
};

export function subagentUsageAvailabilityNote(connectorId: string): string | undefined {
  return SUBAGENT_USAGE_NOTES[connectorId];
}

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

// Fork copies keep these call ids verbatim and the ids never repeat across sessions,
// so a copied edit is recognised by its tool_use_id alone.
const FORK_STABLE_TOOL_USE_IDS = new Set(['codex']);

export function connectorsWithForkStableToolUseIds(): string[] {
  return [...FORK_STABLE_TOOL_USE_IDS];
}
