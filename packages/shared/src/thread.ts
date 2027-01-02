import type {
  ContentBlock,
  MessageRole,
  MessageUsage,
  ModelId,
  TextBlock,
  ThinkingBlock,
} from './events.js';

export interface ToolInteraction {
  kind: 'tool';
  id: string;
  name: string;
  input: unknown;
  result?: {
    isError: boolean;
    content: ContentBlock[];
  };
}

export interface ParsedTextBlock extends TextBlock {
  kind: 'text';
}

export interface ParsedThinkingBlock extends Omit<ThinkingBlock, 'signature'> {
  kind: 'thinking';
}

export interface ParsedAttachmentBlock {
  kind: 'attachment';
  attachment: unknown;
}

export type ThreadBlock =
  | ParsedTextBlock
  | ParsedThinkingBlock
  | ToolInteraction
  | ParsedAttachmentBlock;

export interface CompactionInfo {
  trigger?: string;
  preTokens?: number;
  postTokens?: number;
  summary?: string;
  isSummaryTurn?: boolean;
}

export interface ThreadItem {
  uuid: string;
  parentUuid: string | null;
  role: MessageRole;
  timestamp: string;
  model?: ModelId;
  usage?: MessageUsage;
  isSidechain: boolean;
  blocks: ThreadBlock[];
  /** Messages holding this turn's tool results; search and insights link to them. */
  resultUuids?: string[];
  compaction?: CompactionInfo;
  /** A user turn that the agent's harness added, where the format marks it. */
  isMeta?: boolean;
  /** A turn that a forked subagent took over from its parent. It is shown, but the run did not make it. */
  copied?: boolean;
}

export function findTurnIndex(thread: readonly ThreadItem[], uuid: string): number {
  const own = thread.findIndex((t) => t.uuid === uuid);
  return own >= 0 ? own : thread.findIndex((t) => t.resultUuids?.includes(uuid));
}

export interface SubagentRun {
  agentId: string;
  agentType: string;
  description: string;
  slug?: string;
  toolUseId?: string;
  spawnUuid?: string;
  parentAgentId?: string;
  messageCount: number;
  toolCallCount: number;
  totalTokens: number;
  thread: ThreadItem[];
}
