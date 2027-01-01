import type { AgentMessageSignal, AgentUsageGranularity } from '@claudescope/shared';

export const DEFAULT_CONNECTOR_ID = 'claude-code';

export const INTERRUPT_PREFIX = '[Request interrupted by user';

// What each transcript format records. A `false` makes the API report "unavailable" instead of a made-up 0.
interface AgentCapabilities {
  usageGranularity: AgentUsageGranularity;
  promptSizedUsage: boolean;
  compaction: boolean;
  toolError: boolean;
  interrupt: boolean;
  refusal: boolean;
  liveState: boolean;
  sessionEnd: boolean;
  agentMessages: AgentMessageSignal;
  subagentLinkage: boolean;
  skillInvocation: boolean;
  subagentInvocation: boolean;
  mcpInvocation: boolean;
  surface: boolean;
  // Rows copied from another session name the client of the session that holds them, not that of the original.
  copiesNameOwnClient?: true;
  // Fork copies keep these call ids verbatim and the ids never repeat across sessions,
  // so a copied edit is recognised by its tool_use_id alone.
  forkStableToolUseIds: boolean;
  // Tools that ask the user a question, so the next user turn can be the answer.
  questionTools?: readonly string[];
  notes?: {
    usage?: string;
    errors?: string;
    skillUsage?: string;
    subagentUsage?: string;
  };
}

const readNote = (agent: string, verb: string): string =>
  `Counted as calls that ${verb} a skill's SKILL.md path — how ${agent} loads a skill. Re-reading or editing the file from a shell counts too.`;

const CAPABILITIES = {
  'claude-code': {
    usageGranularity: 'per-response',
    promptSizedUsage: true,
    compaction: true,
    toolError: true,
    interrupt: true,
    refusal: true,
    liveState: true,
    sessionEnd: false,
    agentMessages: 'mid-run',
    subagentLinkage: true,
    skillInvocation: true,
    subagentInvocation: true,
    mcpInvocation: true,
    surface: true,
    forkStableToolUseIds: false,
    questionTools: ['AskUserQuestion'],
  },
  codex: {
    usageGranularity: 'per-response',
    promptSizedUsage: true,
    compaction: true,
    toolError: true,
    interrupt: false,
    refusal: true,
    liveState: true,
    sessionEnd: false,
    agentMessages: 'mid-run',
    subagentLinkage: true,
    skillInvocation: true,
    subagentInvocation: true,
    mcpInvocation: true,
    surface: true,
    copiesNameOwnClient: true,
    forkStableToolUseIds: true,
    questionTools: ['request_user_input', 'request_user_input_async'],
    notes: {
      skillUsage: readNote('Codex', 'read'),
    },
  },
  junie: {
    usageGranularity: 'per-response',
    promptSizedUsage: false,
    compaction: false,
    toolError: false,
    interrupt: false,
    refusal: false,
    liveState: false,
    sessionEnd: false,
    agentMessages: 'none',
    subagentLinkage: false,
    skillInvocation: true,
    subagentInvocation: false,
    mcpInvocation: false,
    surface: false,
    forkStableToolUseIds: false,
    notes: {
      usage: 'Junie delegates via plain terminal commands, so subagent usage is invisible.',
      errors: 'Junie tool results are plain strings — the format has no error signal.',
      subagentUsage:
        "Junie's transcripts don't record which subagent it delegated to, so subagent usage is unavailable.",
    },
  },
  pi: {
    usageGranularity: 'per-response',
    promptSizedUsage: true,
    compaction: true,
    toolError: true,
    interrupt: false,
    refusal: false,
    liveState: true,
    sessionEnd: false,
    agentMessages: 'spawn-result',
    subagentLinkage: true,
    skillInvocation: true,
    subagentInvocation: true,
    mcpInvocation: false,
    surface: false,
    forkStableToolUseIds: false,
    notes: {
      skillUsage: `${readNote('pi', 'read')} Single-file skills (skills/<name>.md) are not counted.`,
    },
  },
  opencode: {
    usageGranularity: 'per-response',
    promptSizedUsage: true,
    compaction: false,
    toolError: true,
    interrupt: false,
    refusal: true,
    liveState: true,
    sessionEnd: false,
    agentMessages: 'spawn-result',
    subagentLinkage: true,
    skillInvocation: true,
    subagentInvocation: true,
    mcpInvocation: true,
    surface: false,
    forkStableToolUseIds: false,
    notes: {
      errors:
        'opencode counts a failed tool call and a command that exits with a code other than 0 as errors. A command that timed out, or that you ran with `!`, is not counted.',
    },
  },
  copilot: {
    usageGranularity: 'session-level',
    promptSizedUsage: false,
    compaction: true,
    toolError: true,
    interrupt: false,
    refusal: true,
    liveState: true,
    sessionEnd: true,
    agentMessages: 'spawn-result',
    subagentLinkage: true,
    skillInvocation: true,
    subagentInvocation: true,
    mcpInvocation: true,
    surface: false,
    forkStableToolUseIds: false,
    notes: {
      usage:
        'Copilot records usage once per session (at shutdown), so per-response ratios are unavailable; crashed or still-running sessions carry no usage.',
      errors: 'Copilot counts permission-denied calls as errors.',
      skillUsage: readNote('Copilot', 'view'),
    },
  },
  antigravity: {
    usageGranularity: 'per-response',
    promptSizedUsage: true,
    compaction: true,
    toolError: true,
    interrupt: false,
    refusal: false,
    liveState: true,
    sessionEnd: false,
    agentMessages: 'spawn-result',
    subagentLinkage: true,
    skillInvocation: true,
    subagentInvocation: true,
    mcpInvocation: true,
    surface: false,
    forkStableToolUseIds: false,
    notes: {
      usage:
        "Antigravity transcripts of older desktop apps may carry no tokens and read as zero, and a compaction's own model call is not counted.",
      errors:
        'Antigravity counts a failed tool result and a command that exits with a code other than 0 as errors. File views, directory listings and code actions of older desktop apps carry no error signal, and a command that moved to the background is not counted.',
      skillUsage: readNote('Antigravity', 'view'),
    },
  },
  grok: {
    usageGranularity: 'per-response',
    promptSizedUsage: false,
    compaction: false,
    toolError: false,
    interrupt: false,
    refusal: false,
    liveState: true,
    sessionEnd: false,
    agentMessages: 'spawn-result',
    subagentLinkage: true,
    skillInvocation: true,
    subagentInvocation: true,
    mcpInvocation: true,
    surface: false,
    forkStableToolUseIds: false,
    notes: {
      usage:
        'Grok records usage once per user turn (in updates.jsonl); a session whose updates file is missing or truncated reports zero tokens.',
    },
  },
  freehand: {
    usageGranularity: 'per-response',
    promptSizedUsage: true,
    compaction: true,
    toolError: true,
    interrupt: true,
    refusal: false,
    liveState: true,
    sessionEnd: false,
    agentMessages: 'none',
    subagentLinkage: false,
    skillInvocation: true,
    subagentInvocation: false,
    mcpInvocation: true,
    surface: false,
    forkStableToolUseIds: false,
    notes: {
      errors:
        'FreeHand counts a command that exited non-zero or timed out. Calls it refused before running (invalid arguments, a hook block) and cancelled commands record no result, so they are not counted.',
      skillUsage: readNote('FreeHand', 'read'),
      subagentUsage:
        'FreeHand has no subagent tool: it delegates by running `freehand -p` as a shell command, so subagent usage is unavailable.',
    },
  },
} satisfies Record<string, AgentCapabilities>;

export type AgentId = keyof typeof CAPABILITIES;

type Signal = {
  [K in keyof AgentCapabilities]-?: AgentCapabilities[K] extends boolean ? K : never;
}[keyof AgentCapabilities];

export const AGENT_IDS = Object.keys(CAPABILITIES);

function capabilitiesOf(connectorId: string): AgentCapabilities | undefined {
  return Object.hasOwn(CAPABILITIES, connectorId) ? CAPABILITIES[connectorId as AgentId] : undefined;
}

const has = (signal: Signal) => (connectorId: string): boolean => capabilitiesOf(connectorId)?.[signal] ?? false;
const having = (signal: Signal) => (): string[] => AGENT_IDS.filter((id) => has(signal)(id));
const lacking = (signal: Signal) => (): string[] => AGENT_IDS.filter((id) => !has(signal)(id));

export function usageGranularity(connectorId: string): AgentUsageGranularity {
  return capabilitiesOf(connectorId)?.usageGranularity ?? 'per-response';
}

export const hasPromptSizedUsage = has('promptSizedUsage');
export const connectorsWithPromptSizedUsage = having('promptSizedUsage');

export const hasCompactionSignal = has('compaction');
export const connectorsWithCompactionSignal = having('compaction');

export const hasToolErrorSignal = has('toolError');
export const connectorsWithToolErrorSignal = having('toolError');
export const connectorsWithoutToolErrorSignal = lacking('toolError');

export const hasInterruptSignal = has('interrupt');
export const connectorsWithInterruptSignal = having('interrupt');
export const connectorsWithoutInterruptSignal = lacking('interrupt');

export const hasRefusalSignal = has('refusal');
export const connectorsWithRefusalSignal = having('refusal');
export const connectorsWithoutRefusalSignal = lacking('refusal');

export const hasLiveStateSignal = has('liveState');
export const connectorsWithLiveStateSignal = having('liveState');
export const connectorsWithoutLiveStateSignal = lacking('liveState');

export const hasSessionEndSignal = has('sessionEnd');
export const connectorsWithSessionEndSignal = having('sessionEnd');
export const connectorsWithoutSessionEndSignal = lacking('sessionEnd');

export function agentMessageSignal(connectorId: string): AgentMessageSignal {
  return capabilitiesOf(connectorId)?.agentMessages ?? 'spawn-result';
}

export function connectorsWithAgentMessageSignal(signal: AgentMessageSignal): string[] {
  return AGENT_IDS.filter((id) => agentMessageSignal(id) === signal);
}

export function hasSubagentLinkage(connectorId: string): boolean {
  return capabilitiesOf(connectorId)?.subagentLinkage ?? true;
}

export const hasSkillInvocationSignal = has('skillInvocation');
export const connectorsWithSkillInvocationSignal = having('skillInvocation');
export const connectorsWithoutSkillInvocationSignal = lacking('skillInvocation');

export const hasSubagentInvocationSignal = has('subagentInvocation');
export const connectorsWithSubagentInvocationSignal = having('subagentInvocation');
export const connectorsWithoutSubagentInvocationSignal = lacking('subagentInvocation');

export const hasMcpInvocationSignal = has('mcpInvocation');
export const connectorsWithMcpInvocationSignal = having('mcpInvocation');
export const connectorsWithoutMcpInvocationSignal = lacking('mcpInvocation');

export const hasSurfaceSignal = has('surface');
export const connectorsWithSurfaceSignal = having('surface');
export const connectorsWithoutSurfaceSignal = lacking('surface');

export function connectorsWhoseCopiesNameOwnClient(): string[] {
  return AGENT_IDS.filter((id) => capabilitiesOf(id)?.copiesNameOwnClient);
}

export const connectorsWithForkStableToolUseIds = having('forkStableToolUseIds');

export function questionTools(connectorId: string): readonly string[] {
  return capabilitiesOf(connectorId)?.questionTools ?? [];
}

export function usageAvailabilityNote(connectorId: string): string | undefined {
  return capabilitiesOf(connectorId)?.notes?.usage;
}

export function errorAvailabilityNote(connectorId: string): string | undefined {
  return capabilitiesOf(connectorId)?.notes?.errors;
}

export function skillUsageAvailabilityNote(connectorId: string): string | undefined {
  return capabilitiesOf(connectorId)?.notes?.skillUsage;
}

export function subagentUsageAvailabilityNote(connectorId: string): string | undefined {
  return capabilitiesOf(connectorId)?.notes?.subagentUsage;
}
