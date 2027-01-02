import type { SessionDetailResponse } from './api.js';
import type { SubagentRun, ThreadBlock, ThreadItem } from './thread.js';
import { extOf, lineDiff } from './diff.js';
import { hasRenderableContent, imageSourceMarkers } from './image-markers.js';
import { redactText } from './redact.js';
import { classifySystemTurn, turnText } from './system-turn.js';

export interface ExportOptions {
  redact: boolean;
  maxToolChars?: number;
}

export function truncateText(text: string, max: number): string {
  if (max <= 0 || text.length <= max) return text;
  return `${text.slice(0, max)}… [truncated, ${text.length - max} more chars]`;
}

const stringify = (v: unknown): string => {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
};

interface Renderers {
  r: (s: string) => string;
  cap: (s: string) => string;
}

function diffBody(oldText: string, newText: string): string {
  return lineDiff(oldText, newText)
    .map((l) => `${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}${l.text}`)
    .join('\n');
}

function fence(lang: string, body: string): string {
  return `\`\`\`${lang}\n${body}\n\`\`\``;
}

function toolToMd(tool: Extract<ThreadBlock, { kind: 'tool' }>, { r, cap }: Renderers): string {
  const input = (tool.input ?? {}) as Record<string, unknown>;
  const path = typeof input.file_path === 'string' ? r(input.file_path) : undefined;
  const head = `**⚙ ${tool.name}**${path ? ` \`${path}\`` : ''}`;
  const resultText = tool.result
    ? tool.result.content.map((b) => (b.type === 'text' ? b.text : stringify(b))).join('\n').trim()
    : '';

  switch (tool.name) {
    case 'Edit':
      return `${head}\n\n${fence('diff', cap(r(diffBody(String(input.old_string ?? ''), String(input.new_string ?? '')))))}`;
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      const body = edits
        .map((e) => {
          const er = (e ?? {}) as Record<string, unknown>;
          return fence('diff', cap(r(diffBody(String(er.old_string ?? ''), String(er.new_string ?? '')))));
        })
        .join('\n\n');
      return `${head}\n\n${body}`;
    }
    case 'Write':
      return `${head}\n\n${fence(extOf(path) ?? '', cap(r(String(input.content ?? ''))))}`;
    case 'Bash': {
      const cmd = fence('bash', cap(r(String(input.command ?? ''))));
      return resultText ? `${head}\n\n${cmd}\n\n${fence('', cap(r(resultText)))}` : `${head}\n\n${cmd}`;
    }
    case 'Read':
      return `${head}\n\n${fence(extOf(path) ?? '', cap(r(resultText)))}`;
    default: {
      const inMd = fence('json', cap(r(stringify(tool.input))));
      return resultText ? `${head}\n\n${inMd}\n\n${fence('', cap(r(resultText)))}` : `${head}\n\n${inMd}`;
    }
  }
}

function blockToMd(block: ThreadBlock, rr: Renderers): string | null {
  switch (block.kind) {
    case 'text': {
      const t = rr.r(block.text).trim();
      return t || null;
    }
    case 'thinking':
      return block.thinking.trim() ? `> 💭 ${rr.r(block.thinking).replace(/\n/g, '\n> ')}` : null;
    case 'tool':
      return toolToMd(block, rr);
    case 'attachment':
      return '_[attachment]_';
  }
}

function turnHeading(item: ThreadItem): string {
  const system = classifySystemTurn(item);
  if (system) return `⚙ ${system.label}`;
  return item.role === 'user' ? '👤 User' : `🤖 Assistant${item.model ? ` · ${item.model}` : ''}`;
}

function turnToMd(item: ThreadItem, rr: Renderers): string | null {
  const text = turnText(item);
  // Without a heading, the path of an image reads as part of the turn before it, which holds the image.
  // A marker that the user typed stays a turn of the user.
  if (!hasRenderableContent(item.blocks) && (item.isMeta || !text.trim())) {
    return imageSourceMarkers(text).map(rr.r).join('\n') || null;
  }
  const body = item.blocks
    .map((b) => blockToMd(b, rr))
    .filter((s): s is string => s !== null)
    .join('\n\n');
  return `### ${turnHeading(item)}\n\n${body}`;
}

function turnsToMd(items: ThreadItem[], rr: Renderers): string[] {
  return items.map((t) => turnToMd(t, rr)).filter((s): s is string => s !== null);
}

export function orderSubagentRunsDepthFirst(runs: SubagentRun[]): SubagentRun[] {
  const byId = new Map(runs.map((r) => [r.agentId, r]));
  const children = new Map<string, SubagentRun[]>();
  const roots: SubagentRun[] = [];
  for (const run of runs) {
    const parent =
      run.parentAgentId !== undefined && run.parentAgentId !== run.agentId
        ? byId.get(run.parentAgentId)
        : undefined;
    if (!parent) {
      roots.push(run);
      continue;
    }
    const siblings = children.get(parent.agentId);
    if (siblings) siblings.push(run);
    else children.set(parent.agentId, [run]);
  }

  const ordered: SubagentRun[] = [];
  const visited = new Set<string>();
  const visit = (run: SubagentRun): void => {
    if (visited.has(run.agentId)) return;
    visited.add(run.agentId);
    ordered.push(run);
    for (const child of children.get(run.agentId) ?? []) visit(child);
  };
  for (const root of roots) visit(root);
  for (const run of runs) if (!visited.has(run.agentId)) visit(run);

  return ordered;
}

function subagentToMd(run: SubagentRun, rr: Renderers, parent?: SubagentRun): string {
  const turns = turnsToMd(run.thread, rr)
    .join('\n\n')
    .replace(/^### /gm, '#### ');
  const head = `### 🧩 Subagent · ${run.agentType} — ${rr.r(run.description || run.agentId)}`;
  const nested = parent ? ` (nested in ${rr.r(parent.description || parent.agentId)})` : '';
  return `${head}${nested}\n\n${turns}`;
}

function renderers(opts: ExportOptions): Renderers {
  const max = opts.maxToolChars ?? 0;
  return {
    r: (s: string) => (opts.redact ? redactText(s) : s),
    cap: (s: string) => truncateText(s, max),
  };
}

export function threadItemsToMarkdown(items: ThreadItem[], opts: ExportOptions): string {
  return turnsToMd(items, renderers(opts)).join('\n\n');
}

export function sessionToMarkdown(data: SessionDetailResponse, opts: ExportOptions): string {
  const { meta, thread, subagents } = data;
  const rr = renderers(opts);
  const { r } = rr;

  const head: string[] = [`# ${r(meta.title || 'Untitled session')}`];
  const facts = [
    meta.gitBranch ? `**Branch:** ${r(meta.gitBranch)}` : '',
    meta.models.length ? `**Models:** ${meta.models.join(', ')}` : '',
    `**Tokens:** ${meta.totalTokens.toLocaleString()}`,
    `**Cost:** $${meta.totalCostUsd.toFixed(2)}`,
  ].filter(Boolean);
  head.push(facts.join(' · '));
  head.push(`${meta.startedAt} → ${meta.endedAt}`);
  if (meta.prUrl) head.push(`**PR:** ${meta.prUrl}`);
  if (opts.redact) head.push('_Exported with redaction (paths & likely secrets masked)._');

  const parts = [head.join('\n\n'), '---', ...turnsToMd(thread, rr)];
  if (subagents.length > 0) {
    const byId = new Map(subagents.map((s) => [s.agentId, s]));
    const ordered = orderSubagentRunsDepthFirst(subagents);
    parts.push(
      '---',
      '## Subagents',
      ...ordered.map((s) => subagentToMd(s, rr, s.parentAgentId ? byId.get(s.parentAgentId) : undefined)),
    );
  }
  return parts.join('\n\n') + '\n';
}
