import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { AssistantEvent, ContentBlock, MessageUsage, SystemEvent, UserEvent } from '@claudescope/shared';
import { toolNamesCsv } from '../tool-names.js';
import { skillNamesCsv } from '../skill-names.js';
import { subagentNamesCsv } from '../subagent-names.js';
import { toolErrorCount, toolErrorText } from '../tool-errors.js';
import { compactionRow, type CanonicalRow } from '../canonical.js';
import { num, rec, str } from '../json.js';

export type PiEvent = UserEvent | AssistantEvent | SystemEvent;

export interface PiSession {
  sessionId: string;
  ownId: string;
  isSidechain: boolean;
  cwd: string;
  events: PiEvent[];
}

export function subagentLabel(task: string): string {
  const line = task.trim().split('\n')[0]?.trim() ?? '';
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

function toUsage(raw: unknown): MessageUsage {
  const u = (raw ?? {}) as Record<string, unknown>;
  return {
    input_tokens: num(u.input),
    output_tokens: num(u.output),
    cache_read_input_tokens: num(u.cacheRead),
    cache_creation_input_tokens: num(u.cacheWrite),
  };
}

function toolUseBlock(b: Record<string, unknown>): ContentBlock {
  const id = str(b.id);
  const args = (b.arguments ?? {}) as Record<string, unknown>;
  switch (str(b.name)) {
    case 'edit': {
      const edits = (Array.isArray(args.edits) ? args.edits : []).map((e) => {
        const er = (e ?? {}) as Record<string, unknown>;
        return { old_string: str(er.oldText), new_string: str(er.newText) };
      });
      return { type: 'tool_use', id, name: 'MultiEdit', input: { file_path: str(args.path), edits } };
    }
    case 'write':
      return {
        type: 'tool_use',
        id,
        name: 'Write',
        input: { file_path: str(args.path), content: str(args.content) || str(args.text) },
      };
    case 'read':
      return {
        type: 'tool_use',
        id,
        name: 'Read',
        input: { file_path: str(args.path), offset: args.offset, limit: args.limit },
      };
    case 'bash':
      return {
        type: 'tool_use',
        id,
        name: 'Bash',
        input: { command: str(args.command), timeout: args.timeout, description: str(args.description) },
      };
    case 'subagent':
      if (str(args.agent) && str(args.task)) {
        return {
          type: 'tool_use',
          id,
          name: 'Task',
          input: {
            description: subagentLabel(str(args.task)),
            subagent_type: str(args.agent),
            prompt: str(args.task),
          },
        };
      }
      return { type: 'tool_use', id, name: str(b.name), input: args };
    default:
      return { type: 'tool_use', id, name: str(b.name), input: args };
  }
}

function assistantBlocks(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) return [];
  const out: ContentBlock[] = [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    const b = c as Record<string, unknown>;
    switch (str(b.type)) {
      case 'text': {
        const text = str(b.text);
        if (text) out.push({ type: 'text', text });
        break;
      }
      case 'thinking':
        out.push({
          type: 'thinking',
          thinking: str(b.thinking),
          ...(str(b.thinkingSignature) ? { signature: str(b.thinkingSignature) } : {}),
        });
        break;
      case 'image': {
        const img = imageBlock(b);
        if (img) out.push(img);
        break;
      }
      case 'toolCall':
        out.push(toolUseBlock(b));
        break;
      default:
        break;
    }
  }
  return out;
}

function imageBlock(b: Record<string, unknown>): ContentBlock | null {
  const data = str(b.data);
  if (!data) return null;
  return {
    type: 'image',
    source: { type: 'base64', media_type: str(b.mimeType) || 'image/png', data },
  };
}

function contentBlocks(content: unknown): ContentBlock[] {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: ContentBlock[] = [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    const b = c as Record<string, unknown>;
    if (str(b.type) === 'text') {
      if (str(b.text)) out.push({ type: 'text', text: str(b.text) });
    } else if (str(b.type) === 'image') {
      const img = imageBlock(b);
      if (img) out.push(img);
    }
  }
  return out;
}

interface PiLine {
  type?: string;
  timestamp?: string;
  message?: {
    role?: string;
    content?: unknown;
    model?: string;
    provider?: string;
    usage?: unknown;
    toolCallId?: string;
    toolName?: string;
    isError?: unknown;
    details?: unknown;
  };
  id?: string;
  cwd?: string;
  summary?: string;
  tokensBefore?: number;
}

function readLines(path: string): PiLine[] | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const lines: PiLine[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      lines.push(JSON.parse(t) as PiLine);
    } catch {}
  }
  return lines;
}

const sessionIdMemo = new Map<string, { fp: string; id: string }>();

export function sessionIdOf(path: string): string {
  let fp = '';
  try {
    const st = statSync(path);
    fp = `${Math.floor(st.mtimeMs)}:${st.size}`;
    const hit = sessionIdMemo.get(path);
    if (hit && hit.fp === fp) return hit.id;
  } catch {}
  const session = readLines(path)?.find((l) => l.type === 'session');
  const id = str(session?.id) || path;
  if (fp) sessionIdMemo.set(path, { fp, id });
  return id;
}

export function parentSessionFile(path: string): string | null {
  if (basename(path) !== 'session.jsonl') return null;
  const runDir = dirname(path);
  if (!/^run-\d+$/.test(basename(runDir))) return null;
  const parentFile = `${dirname(dirname(runDir))}.jsonl`;
  return existsSync(parentFile) ? parentFile : null;
}

export function rootSessionFile(path: string): string {
  let root = path;
  for (let parent = parentSessionFile(root); parent; parent = parentSessionFile(root)) root = parent;
  return root;
}

export function parsePiSession(path: string): PiSession | null {
  const lines = readLines(path);
  if (!lines) return null;

  const session = lines.find((l) => l.type === 'session');
  const ownId = str(session?.id) || path;
  const cwd = str(session?.cwd);

  const rootFile = rootSessionFile(path);
  const isSidechain = rootFile !== path;
  const sessionId = isSidechain ? sessionIdOf(rootFile) : ownId;

  const events: PiEvent[] = [];
  let seq = 0;
  let prevUuid: string | null = null;
  const nextUuid = (): string => `${ownId}-${seq++}`;

  let toolResults: ContentBlock[] = [];
  let toolResultTs = '';
  const flushToolResults = (): void => {
    if (toolResults.length === 0) return;
    const uuid = nextUuid();
    events.push({
      uuid,
      parentUuid: prevUuid,
      sessionId,
      timestamp: toolResultTs,
      cwd,
      isSidechain,
      type: 'user',
      message: { role: 'user', content: toolResults },
    } as UserEvent);
    prevUuid = uuid;
    toolResults = [];
    toolResultTs = '';
  };

  for (const line of lines) {
    if (line.type === 'compaction') {
      flushToolResults();
      const summary = str(line.summary);
      const preTokens = num(line.tokensBefore);
      events.push({
        // Compaction markers sit outside the message chain.
        uuid: nextUuid(),
        parentUuid: prevUuid,
        sessionId,
        timestamp: str(line.timestamp),
        cwd,
        isSidechain,
        type: 'system',
        subtype: 'compact_boundary',
        ...(summary ? { summary } : {}),
        ...(preTokens > 0 ? { compactMetadata: { preTokens } } : {}),
      } as SystemEvent);
      continue;
    }
    if (line.type !== 'message' || !line.message) continue;
    const msg = line.message;
    const role = str(msg.role);
    const ts = str(line.timestamp);

    if (role === 'toolResult') {
      toolResults.push({
        type: 'tool_result',
        tool_use_id: str(msg.toolCallId),
        content: contentBlocks(msg.content),
        ...(msg.isError === true ? { is_error: true } : {}),
      });
      if (!toolResultTs) toolResultTs = ts;
      continue;
    }

    flushToolResults();

    if (role === 'assistant') {
      const uuid = nextUuid();
      events.push({
        uuid,
        parentUuid: prevUuid,
        sessionId,
        timestamp: ts,
        cwd,
        isSidechain,
        type: 'assistant',
        message: {
          role: 'assistant',
          model: str(msg.model),
          provider: str(msg.provider) || undefined,
          content: assistantBlocks(msg.content),
          usage: toUsage(msg.usage),
        },
      } as AssistantEvent);
      prevUuid = uuid;
    } else if (role === 'user') {
      const uuid = nextUuid();
      events.push({
        uuid,
        parentUuid: prevUuid,
        sessionId,
        timestamp: ts,
        cwd,
        isSidechain,
        type: 'user',
        message: { role: 'user', content: contentBlocks(msg.content) },
      } as UserEvent);
      prevUuid = uuid;
    }
  }
  flushToolResults();

  return { sessionId, ownId, isSidechain, cwd, events };
}

export interface PiSubagentRun {
  runId: string;
  runIndex: number;
  agentType: string;
  description: string;
}

export function subagentRuns(path: string): PiSubagentRun[] {
  const lines = readLines(path);
  if (!lines) return [];

  const taskByCallId = new Map<string, string>();
  for (const l of lines) {
    if (l.type !== 'message' || str(l.message?.role) !== 'assistant') continue;
    const content = l.message?.content;
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      const b = rec(c);
      const args = rec(b.arguments);
      if (str(b.type) === 'toolCall' && str(b.name) === 'subagent' && str(args.task)) {
        taskByCallId.set(str(b.id), str(args.task));
      }
    }
  }

  const runs: PiSubagentRun[] = [];
  for (const l of lines) {
    const msg = l.message;
    if (l.type !== 'message' || !msg) continue;
    if (str(msg.role) !== 'toolResult' || str(msg.toolName) !== 'subagent') continue;
    const details = rec(msg.details);
    const runId = str(details.runId);
    if (!runId) continue;
    const task = taskByCallId.get(str(msg.toolCallId));
    const results = Array.isArray(details.results) ? details.results : [];
    results.forEach((r, i) => {
      const rr = rec(r);
      runs.push({
        runId,
        runIndex: i,
        agentType: str(rr.agent),
        description: subagentLabel(task ?? str(rr.task)),
      });
    });
  }
  return runs;
}

function piSubagentNamesCsv(content: readonly ContentBlock[]): string {
  const names: string[] = [];
  for (const b of content) {
    if (b.type !== 'tool_use') continue;
    if (b.name !== 'subagent') {
      const csv = subagentNamesCsv([b]);
      if (csv) names.push(csv);
      continue;
    }
    const input = (b.input ?? {}) as { tasks?: unknown; chain?: unknown };
    for (const list of [input.tasks, input.chain]) {
      if (!Array.isArray(list)) continue;
      for (const t of list) {
        const agent = str((t as { agent?: unknown } | null)?.agent);
        if (agent && !agent.includes(',')) names.push(agent);
      }
    }
  }
  return names.join(',');
}

export function toCanonicalRows(session: PiSession, filePath: string): CanonicalRow[] {
  return session.events.map((e) => {
    if (e.type === 'system') {
      return compactionRow(
        {
          file_path: filePath,
          session_id: session.sessionId,
          uuid: e.uuid,
          parent_uuid: e.parentUuid,
          ts: e.timestamp,
          cwd: session.cwd,
          is_sidechain: session.isSidechain,
        },
        e.compactMetadata?.preTokens !== undefined ? { preTokens: e.compactMetadata.preTokens } : {},
      );
    }
    const msg = e.message;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const usage = (msg as { usage?: MessageUsage }).usage;
    const text = content
      .map((b) => (b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : ''))
      .filter(Boolean)
      .join(' ');
    return {
      file_path: filePath,
      session_id: session.sessionId,
      uuid: e.uuid,
      parent_uuid: e.parentUuid,
      role: msg.role,
      type: e.type,
      ts: e.timestamp,
      cwd: session.cwd,
      git_branch: null,
      model: (msg as { model?: string }).model ?? null,
      provider: (msg as { provider?: string }).provider ?? null,
      input_tokens: num(usage?.input_tokens),
      output_tokens: num(usage?.output_tokens),
      cache_read_tokens: num(usage?.cache_read_input_tokens),
      cache_write_tokens: num(usage?.cache_creation_input_tokens),
      cache_write_1h_tokens: 0,
      service_tier: null,
      speed: null,
      is_sidechain: session.isSidechain,
      tool_use_count: content.filter((b) => b.type === 'tool_use').length,
      tool_names: toolNamesCsv(content),
      tool_error_count: toolErrorCount(content),
      tool_error_text: toolErrorText(content),
      skill_names: skillNamesCsv(content),
      subagent_names: piSubagentNamesCsv(content),
      text_content: text,
    };
  });
}
