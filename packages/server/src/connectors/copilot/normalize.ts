import { readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type {
  AssistantEvent,
  ContentBlock,
  MessageUsage,
  SystemEvent,
  ToolResultBlock,
  UserEvent,
} from '@claudescope/shared';
import { IMAGE_MIME, resolveImageWithin } from '../safe-image.js';
import { mcpToolName } from '../tool-names.js';
import { compactionRow, messageRow, type CanonicalRow } from '../canonical.js';
import { num, rec, str } from '../json.js';

export const COPILOT_DENIED_TEXTS = {
  user: 'Permission denied by the user.',
  'assisted approval': 'Permission denied by assisted approval.',
  'permission rule': 'Permission denied by a permission rule.',
  'no approval rule': 'Permission denied: no approval rule allows it and the user could not be asked.',
  'content exclusion policy': 'Permission denied by a content exclusion policy.',
  'permission hook': 'Permission denied by a permission request hook.',
} as const;

function deniedText(kind: string, decisionSource: string): string {
  const t = COPILOT_DENIED_TEXTS;
  switch (kind) {
    case 'denied-interactively-by-user':
      return decisionSource === 'assisted_approval' ? t['assisted approval'] : t.user;
    case 'denied-by-rules':
      return t['permission rule'];
    case 'denied-no-approval-rule-and-could-not-request-from-user':
      return t['no approval rule'];
    case 'denied-by-content-exclusion-policy':
      return t['content exclusion policy'];
    case 'denied-by-permission-request-hook':
      return t['permission hook'];
    default:
      return `Permission denied (${kind}).`;
  }
}

const SHELL_RESULT_TOOL_RE = /^(?:(?:read|write)_)?(?:bash|powershell)$/;

// Copilot puts this line after the output, which can hold a line like it.
const EXIT_LINE_RE =
  /(?:^|\n)<(?:shellId: [^\n]+ completed|command with id: [^\n]+ exited|exited) with exit code (-?\d+)>\s*$/;

/** The exit code of the command that a result reports. Null when it records none. */
function commandExitCode(data: Record<string, unknown>, toolName: string): number | null {
  const recorded = [rec(data.shellExecution).exitCode, rec(rec(data.toolTelemetry).metrics).exit_code];
  const code = recorded.find((c) => typeof c === 'number');
  if (typeof code === 'number') return code;
  if (!SHELL_RESULT_TOOL_RE.test(toolName)) return null;
  const line = EXIT_LINE_RE.exec(str(rec(data.result).content));
  return line ? Number(line[1]) : null;
}

export type CopilotThreadEvent = UserEvent | AssistantEvent | SystemEvent;

export interface CopilotSubagent {
  agentId: string;
  agentType: string;
  description: string;
  parentAgentId?: string;
  events: CopilotThreadEvent[];
}

export interface CopilotSession {
  sessionId: string;
  cwd: string;
  branch: string | null;
  title: string;
  events: CopilotThreadEvent[];
  subagents: CopilotSubagent[];
  endedAt?: string;
}

const tokenCount = (v: unknown): number => num(rec(v).tokenCount);

function shutdownUsage(data: Record<string, unknown>): MessageUsage {
  const td = rec(data.tokenDetails);
  return {
    input_tokens: tokenCount(td.input),
    output_tokens: tokenCount(td.output),
    cache_read_input_tokens: tokenCount(td.cache_read),
    cache_creation_input_tokens: tokenCount(td.cache_write),
  };
}

const zeroUsage = (): MessageUsage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

function toolUseBlock(
  name: string,
  args: Record<string, unknown>,
  id: string,
  succeeded: boolean,
): ContentBlock {
  switch (name) {
    case 'edit':
      if (succeeded) {
        return {
          type: 'tool_use',
          id,
          name: 'Edit',
          input: { file_path: str(args.path), old_string: str(args.old_str), new_string: str(args.new_str) },
        };
      }
      break;
    case 'create':
    case 'write':
      if (succeeded) {
        return {
          type: 'tool_use',
          id,
          name: 'Write',
          input: { file_path: str(args.path), content: str(args.content) },
        };
      }
      break;
    case 'view':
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
  }
  return { type: 'tool_use', id, name, input: args };
}

function resolveImage(sessionDir: string, displayName: string): ContentBlock | null {
  const name = basename(displayName);
  if (!name) return null;
  const filesDir = join(sessionDir, 'files');
  return resolveImageWithin(filesDir, join(filesDir, name));
}

export function attachmentImagePaths(eventsPath: string): string[] {
  let raw: string;
  try {
    raw = readFileSync(eventsPath, 'utf8');
  } catch {
    return [];
  }
  const filesDir = join(dirname(eventsPath), 'files');
  const out = new Set<string>();
  for (const line of raw.split('\n')) {
    let ev: CopilotEvent;
    try {
      ev = JSON.parse(line) as CopilotEvent;
    } catch {
      continue;
    }
    if (ev?.type !== 'user.message') continue;
    const atts = rec(ev.data).attachments;
    for (const a of Array.isArray(atts) ? atts : []) {
      const att = rec(a);
      const name = basename(str(att.displayName));
      if (str(att.type) === 'file' && name && IMAGE_MIME[extname(name).toLowerCase()]) {
        out.add(join(filesDir, name));
      }
    }
  }
  return [...out];
}

function userBlocks(
  data: Record<string, unknown>,
  sessionDir: string,
  resolveImages: boolean,
): ContentBlock[] {
  const out: ContentBlock[] = [];
  const text = str(data.content);
  if (text) out.push({ type: 'text', text });
  if (resolveImages) {
    const atts = Array.isArray(data.attachments) ? data.attachments : [];
    for (const a of atts) {
      const att = rec(a);
      if (str(att.type) === 'file') {
        const img = resolveImage(sessionDir, str(att.displayName));
        if (img) out.push(img);
      }
    }
  }
  return out;
}

interface CopilotEvent {
  type?: string;
  data?: unknown;
  id?: string;
  timestamp?: string;
  parentId?: string | null;
  agentId?: string;
}

interface TurnStream {
  events: CopilotThreadEvent[];
  seq: number;
  prevUuid: string | null;
  uuidPrefix: string;
  sidechain: boolean;
  model: string;
}

function readWorkspaceYaml(path: string): { name?: string; cwd?: string; branch?: string } {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return {};
  }
  const get = (key: string): string | undefined => {
    const m = raw.match(new RegExp(`^${key}:[ \\t]*(.+?)[ \\t]*$`, 'm'));
    return m?.[1]?.replace(/^['"]|['"]$/g, '');
  };
  return { name: get('name'), cwd: get('cwd'), branch: get('branch') };
}

export function parseCopilotSession(
  path: string,
  opts: { resolveImages?: boolean } = {},
): CopilotSession | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const lines: CopilotEvent[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      lines.push(JSON.parse(t) as CopilotEvent);
    } catch {}
  }

  const sessionDir = dirname(path);
  const ws = readWorkspaceYaml(join(sessionDir, 'workspace.yaml'));
  let sessionId = basename(sessionDir) || path;
  let cwd = '';
  let branch: string | null = null;

  const resultById = new Map<string, { content: string; isError: boolean; ran: boolean }>();
  const toolNameById = new Map<string, string>();
  const deniedById = new Map<string, string>();
  const toolCallByRequest = new Map<string, string>();
  const agentMetaById = new Map<string, { agentType: string; model: string }>();
  const knownAgentIds = new Set<string>();
  const taskDescById = new Map<string, string>();
  const taskOwnerById = new Map<string, string>();
  const mcpServerById = new Map<string, string>();
  for (const ev of lines) {
    const d = rec(ev.data);
    if (str(ev.agentId)) knownAgentIds.add(str(ev.agentId));
    if (ev.type === 'assistant.message') {
      const reqs = Array.isArray(d.toolRequests) ? d.toolRequests : [];
      for (const r of reqs) {
        const tr = rec(r);
        toolNameById.set(str(tr.toolCallId), str(tr.name));
        if (str(tr.name) === 'task' && str(tr.toolCallId)) {
          taskDescById.set(str(tr.toolCallId), str(rec(tr.arguments).description));
          taskOwnerById.set(str(tr.toolCallId), str(ev.agentId));
        }
      }
    } else if (ev.type === 'session.start') {
      const ctx = rec(d.context);
      if (str(d.sessionId)) sessionId = str(d.sessionId);
      if (str(ctx.cwd)) cwd = str(ctx.cwd);
      if (str(ctx.branch)) branch = str(ctx.branch);
    } else if (ev.type === 'tool.execution_start') {
      const server = str(d.mcpConfigServerName) || str(d.mcpServerName);
      if (server && str(d.toolCallId)) mcpServerById.set(str(d.toolCallId), server);
    } else if (ev.type === 'tool.execution_complete') {
      const id = str(d.toolCallId);
      // `success` is true for a command that ran, whatever its exit code.
      const ran = d.success !== false;
      const exitCode = commandExitCode(d, toolNameById.get(id) ?? '');
      resultById.set(id, {
        // A call that failed before it ran has no `result`, only an `error`.
        content: str(rec(d.result).content) || str(rec(d.error).message),
        isError: !ran || (exitCode !== null && exitCode !== 0),
        ran,
      });
    } else if (ev.type === 'permission.requested') {
      const id = str(rec(d.permissionRequest).toolCallId);
      if (id && str(d.requestId)) toolCallByRequest.set(str(d.requestId), id);
    } else if (ev.type === 'permission.completed') {
      const r = rec(d.result);
      const id = str(d.toolCallId) || toolCallByRequest.get(str(d.requestId)) || '';
      if (id && str(r.kind).startsWith('denied')) deniedById.set(id, deniedText(str(r.kind), str(d.decisionSource)));
    } else if (ev.type === 'subagent.started') {
      const id = str(d.toolCallId) || str(ev.agentId);
      if (id) {
        knownAgentIds.add(id);
        agentMetaById.set(id, { agentType: str(d.agentName), model: str(d.model) });
      }
    }
  }
  for (const [id, text] of deniedById) {
    if (!resultById.get(id)?.ran) resultById.set(id, { content: text, isError: true, ran: false });
  }
  if (!cwd && ws.cwd) cwd = ws.cwd;
  if (!branch && ws.branch) branch = ws.branch;
  const title = ws.name ?? '';
  const resolveImages = opts.resolveImages ?? false;

  const main: TurnStream = {
    events: [],
    seq: 0,
    prevUuid: null,
    uuidPrefix: sessionId,
    sidechain: false,
    model: '',
  };
  const subStreams = new Map<string, TurnStream>();
  const subStream = (agentId: string): TurnStream => {
    let s = subStreams.get(agentId);
    if (!s) {
      s = {
        events: [],
        seq: 0,
        prevUuid: null,
        uuidPrefix: `${sessionId}-${agentId}`,
        sidechain: true,
        model: agentMetaById.get(agentId)?.model ?? '',
      };
      subStreams.set(agentId, s);
    }
    return s;
  };

  const envelope = (ts: string, sidechain: boolean): Pick<
    UserEvent,
    'sessionId' | 'timestamp' | 'cwd' | 'gitBranch' | 'isSidechain'
  > => ({
    sessionId,
    timestamp: ts,
    cwd,
    ...(branch ? { gitBranch: branch } : {}),
    isSidechain: sidechain,
  });

  const pushUser = (s: TurnStream, ts: string, content: ContentBlock[]): void => {
    const uuid = `${s.uuidPrefix}-${s.seq++}`;
    s.events.push({ uuid, parentUuid: s.prevUuid, ...envelope(ts, s.sidechain), type: 'user', message: { role: 'user', content } } as UserEvent);
    s.prevUuid = uuid;
  };

  const pushCompaction = (s: TurnStream, ts: string): void => {
    s.events.push({
      uuid: `${s.uuidPrefix}-${s.seq++}`,
      parentUuid: s.prevUuid,
      ...envelope(ts, s.sidechain),
      type: 'system',
      subtype: 'compact_boundary',
    } as SystemEvent);
  };

  const assistantTurn = (s: TurnStream, d: Record<string, unknown>, ts: string): void => {
    if (str(d.model)) s.model = str(d.model);
    const blocks: ContentBlock[] = [];
    const reasoning = str(d.reasoningOpaque);
    if (reasoning) blocks.push({ type: 'thinking', thinking: '', signature: reasoning });
    const text = str(d.content);
    if (text) blocks.push({ type: 'text', text });
    const toolResults: ToolResultBlock[] = [];
    const reqs = Array.isArray(d.toolRequests) ? d.toolRequests : [];
    for (const r of reqs) {
      const tr = rec(r);
      const id = str(tr.toolCallId);
      const args = rec(tr.arguments);
      const outcome = resultById.get(id);
      const mcpServer = mcpServerById.get(id) ?? str(tr.mcpServerName);
      blocks.push(
        str(tr.name) === 'task' && knownAgentIds.has(id)
          ? {
              type: 'tool_use',
              id,
              name: 'Task',
              input: {
                description: str(args.description),
                subagent_type: agentMetaById.get(id)?.agentType ?? '',
                prompt: str(args.prompt),
              },
            }
          : mcpServer
            ? { type: 'tool_use', id, name: mcpToolName(mcpServer, str(tr.mcpToolName) || str(tr.name)), input: args }
            : toolUseBlock(str(tr.name), args, id, !!outcome && !outcome.isError),
      );
      if (outcome) {
        toolResults.push({
          type: 'tool_result',
          tool_use_id: id,
          content: outcome.content,
          ...(outcome.isError ? { is_error: true } : {}),
        });
      }
    }
    if (blocks.length === 0) return;
    const uuid = `${s.uuidPrefix}-${s.seq++}`;
    s.events.push({
      uuid,
      parentUuid: s.prevUuid,
      ...envelope(ts, s.sidechain),
      type: 'assistant',
      message: { role: 'assistant', model: s.model, content: blocks, usage: zeroUsage() },
    } as AssistantEvent);
    s.prevUuid = uuid;
    if (toolResults.length > 0) pushUser(s, ts, toolResults);
  };

  let shutdown: MessageUsage | null = null;
  let endedAt: string | undefined;
  for (const ev of lines) {
    const d = rec(ev.data);
    const ts = str(ev.timestamp);
    if (ev.type === 'subagent.started' || ev.type === 'subagent.completed') continue;
    const stream = str(ev.agentId) ? subStream(str(ev.agentId)) : main;
    if (endedAt && (ev.type === 'user.message' || ev.type === 'assistant.message')) endedAt = undefined;
    if (ev.type === 'session.model_change') {
      if (str(d.newModel)) stream.model = str(d.newModel);
    } else if (ev.type === 'user.message') {
      pushUser(stream, ts, userBlocks(d, sessionDir, resolveImages));
    } else if (ev.type === 'assistant.message') {
      assistantTurn(stream, d, ts);
    } else if (ev.type === 'session.context_changed') {
      if (str(d.reason) === 'compaction') pushCompaction(stream, ts);
    } else if (ev.type === 'session.shutdown') {
      shutdown = shutdownUsage(d);
      if (ts) endedAt = ts;
    }
  }

  // Copilot records usage once per session, at shutdown.
  if (shutdown) {
    for (let i = main.events.length - 1; i >= 0; i--) {
      const e = main.events[i];
      if (e && e.type === 'assistant') {
        e.message.usage = shutdown;
        break;
      }
    }
  }

  const subagents: CopilotSubagent[] = [];
  for (const [agentId, s] of subStreams) {
    if (s.events.length === 0) continue;
    const owner = taskOwnerById.get(agentId) ?? '';
    subagents.push({
      agentId,
      agentType: agentMetaById.get(agentId)?.agentType ?? '',
      description: taskDescById.get(agentId) ?? '',
      ...(owner && owner !== agentId ? { parentAgentId: owner } : {}),
      events: s.events,
    });
  }

  return {
    sessionId,
    cwd,
    branch,
    title,
    events: main.events,
    subagents,
    ...(endedAt ? { endedAt } : {}),
  };
}

export function toCanonicalRows(session: CopilotSession, filePath: string): CanonicalRow[] {
  const all = [...session.events, ...session.subagents.flatMap((s) => s.events)];
  return all.map((e) => {
    const identity = {
      file_path: filePath,
      session_id: session.sessionId,
      cwd: session.cwd,
      is_sidechain: e.isSidechain === true,
    };
    if (e.type === 'system') return compactionRow(e, identity);
    return messageRow(e, { ...identity, git_branch: session.branch, title: session.title });
  });
}
