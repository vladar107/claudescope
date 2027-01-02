import type {
  AgentMessage,
  SubagentRun,
  ThreadItem,
  ToolInteraction,
} from '@claudescope/shared';
import type { InterAgentSignals } from '../../connectors/types.js';
import { agentMessageSignal } from '../agents/capabilities.js';
import { SUBAGENT_TOOL_NAMES } from '../sessions/parser.js';

export interface AgentMessagesInput {
  connectorId: string;
  thread: ThreadItem[];
  runs: SubagentRun[];
  signals?: InterAgentSignals;
  activeAgentIds?: ReadonlySet<string>;
}

const TEXT_CAP = 2000;
const MAIN = 'main';

interface Carrier {
  item: ThreadItem;
  owner: string;
  tool: ToolInteraction;
}

const cap = (s: string): string => (s.length > TEXT_CAP ? `${s.slice(0, TEXT_CAP)}…` : s);

function parseMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();

function lastSegment(s: string): string {
  return (s.split('/').filter(Boolean).pop() ?? '').toLowerCase();
}

function toolResultText(tool: ToolInteraction): string {
  return (tool.result?.content ?? [])
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('\n')
    .trim();
}

function lastAssistantText(thread: ThreadItem[]): { item: ThreadItem; text: string } | undefined {
  for (let i = thread.length - 1; i >= 0; i--) {
    const item = thread[i]!;
    if (item.role !== 'assistant') continue;
    for (let j = item.blocks.length - 1; j >= 0; j--) {
      const b = item.blocks[j]!;
      if (b.kind === 'text' && b.text.trim()) return { item, text: b.text.trim() };
    }
  }
  return undefined;
}

interface DeliveredReport {
  item: ThreadItem;
  text: string;
  at: number;
}

// A run that is resumed delivers more than one.
function deliveredReports(thread: ThreadItem[], signals: InterAgentSignals | undefined): DeliveredReport[] {
  return thread.flatMap((item) =>
    item.blocks.flatMap((b) => {
      const text = b.kind === 'tool' ? signals?.handBack?.(b)?.text?.trim() : undefined;
      const at = parseMs(item.timestamp);
      return text && at !== undefined ? [{ item, text, at }] : [];
    }),
  );
}

function recordedReports(
  delivered: DeliveredReport[],
  records: { item: ThreadItem; text?: string }[],
): Set<DeliveredReport> {
  const found = new Set<DeliveredReport>();
  const changed = records.filter((r) => {
    const same = delivered.find((d) => !found.has(d) && d.text === r.text);
    if (same) found.add(same);
    return !same;
  });
  // The harness can change the text of a report, so the rest pair by time.
  for (const r of changed) {
    const at = parseMs(r.item.timestamp) ?? Infinity;
    const last = delivered.filter((d) => !found.has(d) && d.at <= at).pop();
    if (last) found.add(last);
  }
  return found;
}

export function buildAgentMessages(input: AgentMessagesInput): AgentMessage[] {
  const signal = agentMessageSignal(input.connectorId);
  if (signal === 'none') return [];
  const signals = signal === 'mid-run' ? input.signals : undefined;
  const { runs } = input;
  const active = input.activeAgentIds ?? new Set<string>();

  const threads: { owner: string; thread: ThreadItem[] }[] = [
    { owner: MAIN, thread: input.thread },
    ...runs.map((r) => ({ owner: r.agentId, thread: r.thread })),
  ];
  const carriers = new Map<string, Carrier>();
  for (const { owner, thread } of threads) {
    for (const item of thread) {
      for (const tool of item.blocks) {
        if (tool.kind === 'tool' && !carriers.has(`${owner}\0${tool.id}`)) {
          carriers.set(`${owner}\0${tool.id}`, { item, owner, tool });
        }
      }
    }
  }
  const anchor = (item: ThreadItem, owner: string) => ({
    anchorUuid: item.uuid,
    ...(owner !== MAIN ? { anchorAgentId: owner } : {}),
  });

  const runById = new Map(runs.map((r) => [r.agentId, r]));
  const resolveTarget = (target: string | undefined): string | undefined => {
    if (!target) return undefined;
    if (runById.has(target)) return target;
    const exact = runs.filter((r) => r.description === target || r.slug === target);
    if (exact.length === 1) return exact[0]!.agentId;
    const seg = lastSegment(target);
    if (!seg) return undefined;
    const loose = runs.filter((r) => lastSegment(r.description) === seg || lastSegment(r.slug ?? '') === seg);
    return loose.length === 1 ? loose[0]!.agentId : undefined;
  };

  const notices: { kind: 'result' | 'notification'; run: SubagentRun; owner: string; item: ThreadItem; text?: string; status?: string }[] = [];
  if (signals?.fromUserText) {
    for (const { owner, thread } of threads) {
      for (const item of thread) {
        if (item.role !== 'user') continue;
        for (const b of item.blocks) {
          if (b.kind !== 'text') continue;
          const n = signals.fromUserText(b.text, item.isMeta === true);
          const run = n && runById.get(n.from);
          if (n && run && run.agentId !== owner) {
            notices.push({ kind: n.kind, run, owner, item, text: n.text, status: n.status });
          }
        }
      }
    }
  }

  const out: AgentMessage[] = [];

  for (const run of runs) {
    const parent = run.parentAgentId ?? MAIN;
    const spawn = run.toolUseId ? carriers.get(`${parent}\0${run.toolUseId}`) : undefined;
    if (spawn) {
      const args = (spawn.tool.input ?? {}) as Record<string, unknown>;
      const prompt = typeof args.prompt === 'string' && args.prompt ? args.prompt : undefined;
      const text = prompt ?? (typeof args.description === 'string' ? args.description : run.description);
      const at = parseMs(spawn.item.timestamp);
      out.push({
        kind: 'spawn',
        from: parent,
        to: run.agentId,
        ...(at !== undefined ? { at } : {}),
        ...(text ? { text: cap(text) } : {}),
        ...anchor(spawn.item, spawn.owner),
      });
    }

    const lastItem = run.thread[run.thread.length - 1];
    const lastAt = parseMs(lastItem?.timestamp);
    const handbacks = notices.filter((n) => n.kind === 'result' && n.run === run);
    for (const explicit of handbacks) {
      const at = parseMs(explicit.item.timestamp);
      out.push({
        kind: 'result',
        from: run.agentId,
        to: explicit.owner,
        ...(at !== undefined ? { at } : {}),
        ...(explicit.text ? { text: cap(explicit.text) } : {}),
        ...anchor(explicit.item, explicit.owner),
      });
    }
    const resultCall = spawn && SUBAGENT_TOOL_NAMES.has(spawn.tool.name) ? spawn : undefined;
    const text = resultCall ? toolResultText(resultCall.tool) : '';
    const asyncLaunch = !!resultCall && !!signals?.isAsyncLaunch?.(resultCall.tool.input, text);
    const launchResult = resultCall && !asyncLaunch ? resultCall : undefined;

    const delivered = deliveredReports(run.thread, signals);
    const recorded = recordedReports(delivered, handbacks);
    const first = delivered[0];
    const launchHoldsFirst = !!first && squash(text).includes(squash(first.text));
    if (first && launchResult && text && !launchHoldsFirst) {
      // The run ended without a hand-back at first, and was resumed.
      const before = lastAssistantText(run.thread.slice(0, run.thread.indexOf(first.item)));
      const at = parseMs((before?.item ?? launchResult.item).timestamp);
      out.push({
        kind: 'result',
        from: run.agentId,
        to: parent,
        ...(at !== undefined ? { at } : {}),
        text: cap(text),
        ...(launchResult.tool.result?.isError ? { status: 'error' } : {}),
        ...anchor(launchResult.item, launchResult.owner),
      });
    }
    for (const report of delivered) {
      // A report that its caller has not received yet has no record in the thread there.
      if (recorded.has(report)) continue;
      const answered = report === first && launchHoldsFirst ? launchResult : undefined;
      out.push({
        kind: 'result',
        from: run.agentId,
        to: parent,
        at: report.at,
        text: cap(report.text),
        ...(answered ? anchor(answered.item, answered.owner) : anchor(report.item, run.agentId)),
      });
    }
    if (delivered.length > 0 || handbacks.length > 0 || active.has(run.agentId)) continue;

    if (launchResult) {
      if (!text) continue;
      const at = lastAt ?? parseMs(launchResult.item.timestamp);
      out.push({
        kind: 'result',
        from: run.agentId,
        to: parent,
        ...(at !== undefined ? { at } : {}),
        text: cap(text),
        ...(launchResult.tool.result?.isError ? { status: 'error' } : {}),
        ...anchor(launchResult.item, launchResult.owner),
      });
      continue;
    }
    const final = lastAssistantText(run.thread);
    if (final) {
      const at = parseMs(final.item.timestamp);
      out.push({
        kind: 'result',
        from: run.agentId,
        to: parent,
        ...(at !== undefined ? { at } : {}),
        text: cap(final.text),
        ...anchor(final.item, run.agentId),
      });
    }
  }

  if (signals) {
    for (const { owner, thread } of threads) {
      for (const item of thread) {
        for (const tool of item.blocks) {
          if (tool.kind !== 'tool' || SUBAGENT_TOOL_NAMES.has(tool.name)) continue;
          const call = signals.fromToolCall?.(tool.name, tool.input);
          if (!call) continue;
          const to = resolveTarget(call.target);
          if (call.target && !to && (call.kind === 'wait' || call.kind === 'stop')) continue;
          const at = parseMs(item.timestamp);
          out.push({
            kind: call.kind,
            from: owner,
            ...(to ? { to } : {}),
            ...(at !== undefined ? { at } : {}),
            ...(call.text ? { text: cap(call.text) } : {}),
            ...(tool.result?.isError ? { status: 'error' } : {}),
            ...anchor(item, owner),
          });
        }
      }
    }
    for (const n of notices) {
      if (n.kind !== 'notification') continue;
      const at = parseMs(n.item.timestamp);
      out.push({
        kind: 'notification',
        from: n.run.agentId,
        to: n.owner,
        ...(at !== undefined ? { at } : {}),
        ...(n.text ? { text: cap(n.text) } : {}),
        ...(n.status ? { status: n.status } : {}),
        ...anchor(n.item, n.owner),
      });
    }
  }

  return out
    .map((m, i) => ({ m, i }))
    .sort((a, b) => {
      if (a.m.at === undefined || b.m.at === undefined) {
        if (a.m.at === b.m.at) return a.i - b.i;
        return a.m.at === undefined ? 1 : -1;
      }
      return a.m.at - b.m.at || a.i - b.i;
    })
    .map(({ m }) => m);
}
