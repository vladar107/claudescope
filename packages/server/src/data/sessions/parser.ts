import type {
  AssistantEvent,
  CompactionInfo,
  ContentBlock,
  MessageUsage,
  RawEvent,
  SubagentRun,
  SystemEvent,
  ThreadBlock,
  ThreadItem,
  ToolInteraction,
  UserEvent,
} from '@claudescope/shared';
import type { SessionData, SubagentHead, SubagentSource } from './loader.js';

function isConversational(e: RawEvent): e is UserEvent | AssistantEvent {
  return e.type === 'user' || e.type === 'assistant';
}

function isCompactBoundary(e: RawEvent): e is SystemEvent {
  return e.type === 'system' && e.subtype === 'compact_boundary';
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function compactionFrom(event: SystemEvent): CompactionInfo {
  const info: CompactionInfo = {};
  const meta = event.compactMetadata;
  if (meta) {
    if (typeof meta.trigger === 'string') info.trigger = meta.trigger;
    const pre = tokenCount(meta.preTokens);
    if (pre !== undefined) info.preTokens = pre;
    const post = tokenCount(meta.postTokens);
    if (post !== undefined) info.postTokens = post;
  }
  if (typeof event.summary === 'string' && event.summary.length > 0) info.summary = event.summary;
  return info;
}

function promptTokens(item: ThreadItem | undefined): number {
  const usage = item?.role === 'assistant' ? item.usage : undefined;
  if (!usage) return 0;
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  );
}

function nearestPromptTokens(items: ThreadItem[], from: number, step: -1 | 1): number {
  for (let i = from; i >= 0 && i < items.length; i += step) {
    const tokens = promptTokens(items[i]);
    if (tokens > 0) return tokens;
  }
  return 0;
}

function deriveCompactionTokens(items: ThreadItem[]): void {
  for (const [index, item] of items.entries()) {
    const { compaction } = item;
    if (!compaction) continue;
    if (compaction.preTokens === undefined) {
      const pre = nearestPromptTokens(items, index - 1, -1);
      if (pre > 0) compaction.preTokens = pre;
    }
    if (compaction.postTokens === undefined) {
      const post = nearestPromptTokens(items, index, 1);
      if (post > 0) compaction.postTokens = post;
    }
  }
}

function messageContent(event: UserEvent | AssistantEvent): string | ContentBlock[] | null {
  const content = (event as { message?: { content?: unknown } }).message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? (content as ContentBlock[]) : null;
}

function normalizeResultContent(content: string | ContentBlock[]): ContentBlock[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  if (Array.isArray(content)) return content;
  return [];
}

export interface AssembleOptions {
  deriveContextSizes?: boolean;
}

export function assembleThread(events: RawEvent[], opts: AssembleOptions = {}): ThreadItem[] {
  const convo = events.filter(isConversational);

  const resultsByToolUseId = new Map<
    string,
    { isError: boolean; content: ContentBlock[] }
  >();
  const resultUuidsByToolUseId = new Map<string, string[]>();
  for (const event of convo) {
    const content = messageContent(event);
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === 'tool_result') {
        resultsByToolUseId.set(block.tool_use_id, {
          isError: block.is_error ?? false,
          content: normalizeResultContent(block.content),
        });
        const uuids = resultUuidsByToolUseId.get(block.tool_use_id);
        if (uuids) uuids.push(event.uuid);
        else resultUuidsByToolUseId.set(block.tool_use_id, [event.uuid]);
      }
    }
  }

  const items: ThreadItem[] = [];
  let pending: CompactionInfo | undefined;
  let openSummary: ThreadItem | undefined;

  for (const event of events) {
    if (isCompactBoundary(event)) {
      const info = compactionFrom(event);
      if (openSummary) {
        openSummary.compaction = { ...openSummary.compaction, ...info };
        openSummary = undefined;
      } else {
        pending = info;
      }
      continue;
    }
    if (!isConversational(event)) continue;

    const blocks = parseBlocks(event, resultsByToolUseId);

    if (blocks.length === 0) continue;

    const item: ThreadItem = {
      uuid: event.uuid,
      parentUuid: event.parentUuid,
      role: event.message.role,
      timestamp: event.timestamp,
      isSidechain: event.isSidechain ?? false,
      blocks,
    };
    const resultUuids = new Set(
      blocks.flatMap((b) => (b.kind === 'tool' ? (resultUuidsByToolUseId.get(b.id) ?? []) : [])),
    );
    if (resultUuids.size > 0) item.resultUuids = [...resultUuids];
    if (event.type === 'assistant') {
      if (event.message.model !== undefined) item.model = event.message.model;
      if (event.message.usage !== undefined) item.usage = event.message.usage;
    }
    if (event.type === 'user' && event.isMeta === true) item.isMeta = true;
    if (event.type === 'user' && event.isCompactSummary === true) {
      item.compaction = { ...pending, isSummaryTurn: true };
      pending = undefined;
      openSummary = item;
    } else {
      openSummary = undefined;
      if (pending) {
        item.compaction = pending;
        pending = undefined;
      }
    }
    items.push(item);
  }

  if (opts.deriveContextSizes !== false) deriveCompactionTokens(items);

  return items;
}

export const SUBAGENT_TOOL_NAMES = new Set(['Agent', 'Task']);
export const WORKFLOW_TOOL_NAME = 'Workflow';

function usageTokens(usage?: MessageUsage): number {
  if (!usage) return 0;
  return (
    (usage.input_tokens ?? 0) +
    (usage.output_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  );
}

function subagentUsageTokens({ events, copiedUuids }: SubagentSource): number {
  const byMessageId = new Map<string, MessageUsage>();
  let total = 0;
  for (const e of events) {
    if (e.type !== 'assistant' || !e.message?.usage || copiedUuids?.has(e.uuid)) continue;
    const usage = e.message.usage;
    const id = e.message.id;
    if (id === undefined) {
      total += usageTokens(usage);
      continue;
    }
    const current = byMessageId.get(id);
    if (!current || (usage.output_tokens ?? 0) > (current.output_tokens ?? 0)) {
      byMessageId.set(id, usage);
    }
  }
  for (const usage of byMessageId.values()) total += usageTokens(usage);
  return total;
}

interface SpawnPoint {
  toolUseId: string;
  spawnUuid: string;
  owner?: string;
  description?: string;
  subagentType?: string;
  prompt?: string;
  used: boolean;
}

interface WorkflowSpawn {
  toolUseId: string;
  spawnUuid: string;
  owner?: string;
  resultText: string;
}

function collectSpawns(
  thread: ThreadItem[],
  owner: string | undefined,
  spawns: SpawnPoint[],
  workflowSpawns: WorkflowSpawn[],
): void {
  for (const item of thread) {
    for (const block of item.blocks) {
      if (block.kind !== 'tool') continue;
      if (SUBAGENT_TOOL_NAMES.has(block.name)) {
        const input = (block.input ?? {}) as Record<string, unknown>;
        spawns.push({
          toolUseId: block.id,
          spawnUuid: item.uuid,
          owner,
          description: typeof input.description === 'string' ? input.description : undefined,
          subagentType: typeof input.subagent_type === 'string' ? input.subagent_type : undefined,
          prompt: typeof input.prompt === 'string' ? input.prompt : undefined,
          used: false,
        });
      } else if (block.name === WORKFLOW_TOOL_NAME) {
        workflowSpawns.push({
          toolUseId: block.id,
          spawnUuid: item.uuid,
          owner,
          resultText: resultText(block),
        });
      }
    }
  }
}

function breakParentCycles(runs: SubagentRun[]): void {
  const byId = new Map(runs.map((r) => [r.agentId, r]));
  const settled = new Set<string>();
  for (const start of runs) {
    if (settled.has(start.agentId)) continue;
    const path: SubagentRun[] = [];
    const onPath = new Set<string>();
    let cur: SubagentRun | undefined = start;
    while (cur !== undefined && !settled.has(cur.agentId)) {
      if (onPath.has(cur.agentId)) {
        const closer = path[path.length - 1]!;
        delete closer.parentAgentId;
        delete closer.toolUseId;
        delete closer.spawnUuid;
        break;
      }
      onPath.add(cur.agentId);
      path.push(cur);
      cur = cur.parentAgentId !== undefined ? byId.get(cur.parentAgentId) : undefined;
    }
    for (const r of path) settled.add(r.agentId);
  }
}

function resultText(tool: ToolInteraction): string {
  if (!tool.result) return '';
  return tool.result.content
    .map((b) => (b.type === 'text' ? b.text : JSON.stringify(b)))
    .join(' ');
}

export interface AssembledRun {
  src: SubagentHead;
  /** Empty for a run that was not read in full, which must not have spawned another. */
  thread: ThreadItem[];
  messageCount: number;
  toolCallCount: number;
  totalTokens: number;
}

export function assembleRunThread(
  { events, copiedUuids }: Pick<SubagentSource, 'events' | 'copiedUuids'>,
  opts: AssembleOptions = {},
): ThreadItem[] {
  const thread = assembleThread(events, opts);
  if (copiedUuids) for (const turn of thread) if (copiedUuids.has(turn.uuid)) turn.copied = true;
  return thread;
}

export function assembleMainThread(
  { mainEvents, copiedUuids }: Pick<SessionData, 'mainEvents' | 'copiedUuids'>,
  opts: AssembleOptions = {},
): ThreadItem[] {
  return assembleRunThread({ events: mainEvents, copiedUuids }, opts);
}

export function assembleRun(src: SubagentSource, opts: AssembleOptions = {}): AssembledRun {
  const thread = assembleRunThread(src, opts);
  const own = thread.filter((t) => !t.copied);
  const toolCallCount = own.reduce(
    (n, t) => n + t.blocks.filter((b) => b.kind === 'tool').length,
    0,
  );
  return { src, thread, messageCount: own.length, toolCallCount, totalTokens: subagentUsageTokens(src) };
}

export function buildSubagentRuns(
  mainThread: ThreadItem[],
  sources: SubagentSource[],
  opts: AssembleOptions = {},
): SubagentRun[] {
  return linkSubagentRuns(mainThread, sources.map((src) => assembleRun(src, opts)));
}

/** Finds the call that spawned each run. The order of `assembled` decides between equal calls. */
export function linkSubagentRuns(mainThread: ThreadItem[], assembled: AssembledRun[]): SubagentRun[] {
  const spawns: SpawnPoint[] = [];
  const workflowSpawns: WorkflowSpawn[] = [];
  collectSpawns(mainThread, undefined, spawns, workflowSpawns);
  const runIds = new Set(assembled.map((a) => a.src.agentId));
  for (const a of assembled) collectSpawns(a.thread, a.src.agentId, spawns, workflowSpawns);

  const runs: SubagentRun[] = [];
  for (const { src, thread, messageCount, toolCallCount, totalTokens } of assembled) {
    // Siblings can reuse the same description under different parents.
    const parent =
      src.parentAgentId && src.parentAgentId !== src.agentId && runIds.has(src.parentAgentId)
        ? src.parentAgentId
        : undefined;
    const inScope = (s: { owner?: string }): boolean =>
      parent !== undefined ? s.owner === parent : s.owner === undefined;

    let match: { toolUseId: string; spawnUuid: string; owner?: string } | undefined;
    const directSpawn = src.toolUseId
      ? spawns.find(
          (s) =>
            !s.used &&
            s.toolUseId === src.toolUseId &&
            s.owner !== src.agentId &&
            (parent === undefined || s.owner === parent || s.owner === undefined),
        )
      : undefined;
    if (directSpawn) {
      directSpawn.used = true;
      match = directSpawn;
    } else if (src.workflowId) {
      match = workflowSpawns.find(
        (w) => inScope(w) && w.resultText.includes(src.workflowId as string),
      );
    } else {
      const canMatch = src.description.length > 0;
      if (canMatch) {
        const sp =
          spawns.find(
            (s) =>
              !s.used &&
              inScope(s) &&
              s.description === src.description &&
              (!s.subagentType || !src.agentType || s.subagentType === src.agentType),
          ) ?? spawns.find((s) => !s.used && inScope(s) && s.description === src.description);
        if (sp) {
          sp.used = true;
          match = sp;
        }
      }

      if (!match && src.prompt && src.prompt.trim().length > 0) {
        const promptMatches = spawns.filter(
          (s) =>
            !s.used &&
            inScope(s) &&
            s.prompt === src.prompt &&
            (!s.subagentType || !src.agentType || s.subagentType === src.agentType),
        );
        if (promptMatches.length === 1) {
          const [sp] = promptMatches;
          if (sp) {
            sp.used = true;
            match = sp;
          }
        }
      }
    }

    const run: SubagentRun = {
      agentId: src.agentId,
      agentType: src.agentType,
      description: src.description,
      messageCount,
      toolCallCount,
      totalTokens,
      thread,
    };
    if (src.slug) run.slug = src.slug;
    if (match) {
      run.toolUseId = match.toolUseId;
      run.spawnUuid = match.spawnUuid;
      if (match.owner !== undefined) run.parentAgentId = match.owner;
    } else if (parent !== undefined) {
      run.parentAgentId = parent;
    }
    runs.push(run);
  }

  breakParentCycles(runs);
  return runs;
}

function parseBlocks(
  event: UserEvent | AssistantEvent,
  resultsByToolUseId: Map<string, { isError: boolean; content: ContentBlock[] }>,
): ThreadBlock[] {
  const content = messageContent(event);

  if (typeof content === 'string') {
    return content.length > 0 ? [{ kind: 'text', type: 'text', text: content }] : [];
  }
  if (content === null) return [];

  const blocks: ThreadBlock[] = [];
  for (const block of content) {
    switch (block.type) {
      case 'text':
        blocks.push({ kind: 'text', type: 'text', text: block.text });
        break;
      case 'thinking':
        blocks.push({ kind: 'thinking', type: 'thinking', thinking: block.thinking });
        break;
      case 'tool_use': {
        const interaction: ToolInteraction = {
          kind: 'tool',
          id: block.id,
          name: block.name,
          input: block.input,
        };
        const result = resultsByToolUseId.get(block.id);
        if (result) interaction.result = result;
        blocks.push(interaction);
        break;
      }
      case 'tool_result':
        break;
      default:
        blocks.push({ kind: 'attachment', attachment: block });
        break;
    }
  }

  return blocks;
}
