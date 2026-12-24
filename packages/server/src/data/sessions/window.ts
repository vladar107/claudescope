import type {
  ContentBlock,
  SessionWindow,
  SubagentRun,
  ThreadBlock,
  ThreadItem,
} from '@claudescope/shared';
import { findTurnIndex, truncateText } from '@claudescope/shared';

export interface WindowParams {
  offset?: number;
  limit?: number;
  around?: string;
  radius?: number;
  tail?: number;
}

export const DEFAULT_RADIUS = 10;

const MAX_PARENT_HOPS = 32;

export function resolveWindow(
  thread: ThreadItem[],
  subagents: SubagentRun[],
  params: WindowParams,
): SessionWindow {
  const total = thread.length;

  if (params.around !== undefined) {
    const radius = params.radius !== undefined && params.radius >= 0 ? params.radius : DEFAULT_RADIUS;
    const { around } = params;
    let idx = findTurnIndex(thread, around);
    let anchorFound = idx >= 0;
    if (!anchorFound) {
      let run = subagents.find((r) => findTurnIndex(r.thread, around) >= 0);
      for (let hop = 0; run?.spawnUuid !== undefined && hop < MAX_PARENT_HOPS; hop++) {
        const spawnUuid = run.spawnUuid;
        idx = thread.findIndex((t) => t.uuid === spawnUuid);
        if (idx >= 0) {
          anchorFound = true;
          break;
        }
        const parentId = run.parentAgentId;
        run = parentId !== undefined ? subagents.find((r) => r.agentId === parentId) : undefined;
      }
    }
    const start = anchorFound ? Math.max(0, idx - radius) : 0;
    const end = anchorFound ? Math.min(total, idx + radius + 1) : Math.min(total, radius * 2 + 1);
    return { offset: start, limit: end - start, total, anchorFound };
  }

  if (params.tail !== undefined) {
    const start = Math.max(total - params.tail, 0);
    return { offset: start, limit: total - start, total };
  }

  const start = Math.min(Math.max(params.offset ?? 0, 0), total);
  const end = params.limit !== undefined && params.limit >= 0 ? Math.min(start + params.limit, total) : total;
  return { offset: start, limit: end - start, total };
}

export function subagentsInWindow(slice: ThreadItem[], subagents: SubagentRun[]): SubagentRun[] {
  const uuids = new Set(slice.map((t) => t.uuid));
  const included = new Set<string>();
  for (const r of subagents) {
    if (r.spawnUuid !== undefined && uuids.has(r.spawnUuid)) included.add(r.agentId);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of subagents) {
      if (!included.has(r.agentId) && r.parentAgentId !== undefined && included.has(r.parentAgentId)) {
        included.add(r.agentId);
        grew = true;
      }
    }
  }
  return subagents.filter((r) => included.has(r.agentId));
}

function truncateBlock(block: ThreadBlock, max: number): ThreadBlock {
  if (block.kind !== 'tool') return block;
  const input =
    block.input && typeof block.input === 'object' && !Array.isArray(block.input)
      ? Object.fromEntries(
          Object.entries(block.input as Record<string, unknown>).map(([k, v]) => [
            k,
            typeof v === 'string' ? truncateText(v, max) : v,
          ]),
        )
      : typeof block.input === 'string'
        ? truncateText(block.input, max)
        : block.input;
  const result = block.result
    ? {
        ...block.result,
        content: block.result.content.map(
          (b): ContentBlock => (b.type === 'text' ? { ...b, text: truncateText(b.text, max) } : b),
        ),
      }
    : block.result;
  return { ...block, input, result };
}

export function truncateToolChars(items: ThreadItem[], max: number): ThreadItem[] {
  if (max <= 0) return items;
  return items.map((item) => ({
    ...item,
    blocks: item.blocks.map((b) => truncateBlock(b, max)),
  }));
}
