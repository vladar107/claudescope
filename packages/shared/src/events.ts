export type ModelId = string;

export type MessageRole = 'user' | 'assistant';

export interface TextBlock {
  type: 'text';
  text: string;
}

export interface ThinkingBlock {
  type: 'thinking';
  thinking: string;
  signature?: string;
}

export interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
  caller?: unknown;
}

export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string | ContentBlock[];
  is_error?: boolean;
}

export interface ImageBlock {
  type: 'image';
  source:
    | { type: 'base64'; media_type: string; data: string }
    | { type: 'url'; url: string };
}

export type ContentBlock = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock | ImageBlock;

export type MessageContent = string | ContentBlock[];

export interface MessageUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: Record<string, number>;
  service_tier?: string;
  speed?: string;
  [key: string]: unknown;
}

export interface RawMessage {
  role: MessageRole;
  content: MessageContent;
  id?: string;
  model?: ModelId;
  type?: string;
  stop_reason?: string | null;
  stop_sequence?: string | null;
  stop_details?: unknown;
  usage?: MessageUsage;
}

interface EventEnvelope {
  uuid: string;
  parentUuid: string | null;
  sessionId: string;
  timestamp: string;
  cwd: string;
  gitBranch?: string;
  version?: string;
  userType?: string;
  isSidechain?: boolean;
  entrypoint?: string;
}

export interface UserEvent extends EventEnvelope {
  type: 'user';
  message: RawMessage;
  permissionMode?: string;
  promptId?: string;
  isMeta?: boolean;
  isCompactSummary?: boolean;
}

export interface AssistantEvent extends EventEnvelope {
  type: 'assistant';
  message: RawMessage;
  requestId?: string;
}

export interface CompactMetadata {
  trigger?: string;
  preTokens?: number;
  postTokens?: number;
  [key: string]: unknown;
}

export interface SystemEvent extends EventEnvelope {
  type: 'system';
  subtype?: string;
  isMeta?: boolean;
  messageCount?: number;
  durationMs?: number;
  content?: string;
  compactMetadata?: CompactMetadata;
  summary?: string;
}

export interface AttachmentEvent extends EventEnvelope {
  type: 'attachment';
  attachment: unknown;
}

export interface FileHistorySnapshotEvent {
  type: 'file-history-snapshot';
  messageId?: string;
  isSnapshotUpdate?: boolean;
  snapshot: unknown;
}

export interface PermissionModeEvent {
  type: 'permission-mode';
  sessionId: string;
  permissionMode: string;
}

export interface AiTitleEvent {
  type: 'ai-title';
  sessionId: string;
  aiTitle: string;
}

export interface LastPromptEvent {
  type: 'last-prompt';
  sessionId: string;
  lastPrompt: string;
  leafUuid?: string;
}

export interface PrLinkEvent {
  type: 'pr-link';
  sessionId: string;
  prNumber: number;
  prRepository: string;
  prUrl: string;
  timestamp?: string;
}

export interface QueueOperationEvent {
  type: 'queue-operation';
  sessionId: string;
  operation: string;
  content?: string;
  timestamp?: string;
}

export type RawEvent =
  | UserEvent
  | AssistantEvent
  | SystemEvent
  | AttachmentEvent
  | FileHistorySnapshotEvent
  | PermissionModeEvent
  | AiTitleEvent
  | LastPromptEvent
  | PrLinkEvent
  | QueueOperationEvent;
