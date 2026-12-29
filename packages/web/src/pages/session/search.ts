import type { SubagentRun, ThreadBlock, ThreadItem } from '@claudescope/shared';

export type RoleFilter = 'all' | 'user' | 'assistant';

export function blockRevealId(turnUuid: string, blockIndex: number): string {
  return `${turnUuid}:${blockIndex}`;
}

export function blockText(block: ThreadBlock): string {
  switch (block.kind) {
    case 'text':
      return block.text;
    case 'thinking':
      return block.thinking;
    case 'tool': {
      const parts = [block.name];
      try {
        parts.push(typeof block.input === 'string' ? block.input : JSON.stringify(block.input));
      } catch {}
      if (block.result) {
        for (const b of block.result.content) {
          if (b.type === 'text') parts.push(b.text);
        }
      }
      return parts.join(' ');
    }
    case 'attachment':
      return '';
  }
}

export interface FinderMatch {
  blockId: string;
  turnUuid: string;
  subagentId?: string;
  occurrenceInBlock: number;
}

export function sameMatch(a: FinderMatch, b: FinderMatch): boolean {
  return a.blockId === b.blockId && a.subagentId === b.subagentId && a.occurrenceInBlock === b.occurrenceInBlock;
}

export interface RevealSets {
  blockIds: Set<string>;
  subagentIds: Set<string>;
}

const matchesRole = (role: string, filter: RoleFilter): boolean =>
  filter === 'all' || role === filter;

export interface CorpusEntry {
  blockId: string;
  turnUuid: string;
  subagentId?: string;
  role: string;
  text: string;
}

function pushTurnEntries(
  turn: ThreadItem,
  subagentId: string | undefined,
  out: CorpusEntry[],
): void {
  turn.blocks.forEach((block, i) => {
    const text = blockText(block).toLowerCase();
    if (!text) return;
    out.push({
      blockId: blockRevealId(turn.uuid, i),
      turnUuid: turn.uuid,
      ...(subagentId ? { subagentId } : {}),
      role: turn.role,
      text,
    });
  });
}

function pushThreadEntries(
  thread: ThreadItem[],
  subagentId: string | undefined,
  subagentsByToolUseId: Map<string, SubagentRun[]>,
  nested: Set<string>,
  out: CorpusEntry[],
): void {
  for (const turn of thread) {
    pushTurnEntries(turn, subagentId, out);
    for (const block of turn.blocks) {
      if (block.kind !== 'tool') continue;
      for (const run of subagentsByToolUseId.get(block.id) ?? []) {
        if (nested.has(run.agentId)) continue;
        nested.add(run.agentId);
        pushThreadEntries(run.thread, run.agentId, subagentsByToolUseId, nested, out);
      }
    }
  }
}

export function buildSearchCorpus(
  thread: ThreadItem[],
  subagents: SubagentRun[],
  subagentsByToolUseId: Map<string, SubagentRun[]>,
): CorpusEntry[] {
  const out: CorpusEntry[] = [];
  const nested = new Set<string>();
  pushThreadEntries(thread, undefined, subagentsByToolUseId, nested, out);
  for (const run of parentsFirst(subagents)) {
    if (nested.has(run.agentId)) continue;
    nested.add(run.agentId);
    pushThreadEntries(run.thread, run.agentId, subagentsByToolUseId, nested, out);
  }
  return out;
}

function parentsFirst(runs: SubagentRun[]): SubagentRun[] {
  const byId = new Map(runs.map((r) => [r.agentId, r]));
  const depthOf = (run: SubagentRun): number => {
    let depth = 0;
    let cur: SubagentRun | undefined = run;
    while (cur?.parentAgentId !== undefined && cur.parentAgentId !== cur.agentId && depth < 32) {
      cur = byId.get(cur.parentAgentId);
      depth++;
    }
    return depth;
  };
  return runs.map((run, i) => ({ run, i, depth: depthOf(run) }))
    .sort((a, b) => a.depth - b.depth || a.i - b.i)
    .map((x) => x.run);
}

export function findMatches(
  corpus: CorpusEntry[],
  query: string,
  filter: RoleFilter,
): FinderMatch[] {
  const out: FinderMatch[] = [];
  const q = query.trim().toLowerCase();
  if (!q) return out;

  for (const entry of corpus) {
    if (!matchesRole(entry.role, filter)) continue;
    let from = 0;
    let occ = 0;
    let idx = entry.text.indexOf(q, from);
    while (idx !== -1) {
      out.push({
        blockId: entry.blockId,
        turnUuid: entry.turnUuid,
        ...(entry.subagentId ? { subagentId: entry.subagentId } : {}),
        occurrenceInBlock: occ,
      });
      occ += 1;
      from = idx + q.length;
      idx = entry.text.indexOf(q, from);
    }
  }
  return out;
}

export function revealForMatch(match: FinderMatch | undefined): RevealSets {
  const blockIds = new Set<string>();
  const subagentIds = new Set<string>();
  if (match) {
    blockIds.add(match.blockId);
    if (match.subagentId) subagentIds.add(match.subagentId);
  }
  return { blockIds, subagentIds };
}
