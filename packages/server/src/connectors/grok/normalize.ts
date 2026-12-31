import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { AssistantEvent, ContentBlock, MessageUsage, UserEvent } from '@claudescope/shared';
import { messageRow, type CanonicalRow } from '../canonical.js';
import { num, rec, str } from '../json.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { isAbsent, isAccessible, listDir } from '../source-files.js';
import { mcpToolInput, mcpToolName } from '../tool-names.js';

export interface GrokSession {
  sessionId: string;
  ownId: string;
  isSidechain: boolean;
  cwd: string;
  title: string;
  events: (UserEvent | AssistantEvent)[];
}

interface GrokChatLine {
  type?: string;
  content?: unknown;
  prompt_index?: unknown;
  summary?: unknown;
  tool_calls?: unknown;
  model_id?: unknown;
  tool_call_id?: unknown;
}

function readJsonl(path: string): Record<string, unknown>[] | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const lines: Record<string, unknown>[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      lines.push(JSON.parse(t) as Record<string, unknown>);
    } catch {}
  }
  return lines;
}

interface GrokSummary {
  id: string;
  cwd: string;
  title: string;
  isSubagent: boolean;
  createdAt: string;
  updatedAt: string;
}

function readSummary(sessionDir: string): GrokSummary {
  let raw: Record<string, unknown> = {};
  try {
    raw = rec(JSON.parse(readFileSync(join(sessionDir, 'summary.json'), 'utf8')));
  } catch {}
  const info = rec(raw.info);
  return {
    id: str(info.id),
    cwd: str(info.cwd),
    title: str(raw.generated_title) || str(raw.session_summary),
    isSubagent: raw.session_kind === 'subagent',
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
  };
}

const cache = ndjsonCache('grok');

// Access can come back without a change of the folder's time.
const parentMapMemo = new Map<string, ParentMap & { fp: string; denied: string[] }>();

interface ParentMap {
  map: Map<string, string>;
  /** Whether a session could not be asked for its runs. */
  incomplete: boolean;
}

function childParentMap(cwdDir: string): ParentMap {
  let fp = '';
  try {
    const st = statSync(cwdDir);
    fp = `${Math.floor(st.mtimeMs)}`;
    const hit = parentMapMemo.get(cwdDir);
    if (hit && hit.fp === fp && !hit.denied.some(isAccessible)) return hit;
  } catch {
    return { map: new Map(), incomplete: false };
  }
  const map = new Map<string, string>();
  const unread: string[] = [];
  const isDirectory = (entry: Dirent): boolean => entry.isDirectory();
  const sessions = new Set(listDir(cwdDir, (path) => unread.push(path)).filter(isDirectory).map((e) => e.name));
  for (const name of sessions) {
    const parentDir = join(cwdDir, name);
    const metaDir = join(parentDir, 'subagents');
    let children: string[];
    try {
      children = readdirSync(metaDir);
    } catch (err) {
      if (!isAbsent(err)) unread.push(metaDir);
      continue;
    }
    for (const childId of children) {
      if (childId !== name) map.set(childId, parentDir);
    }
  }
  // Only the parent names its runs, so while one cannot be read, a run stays where it was.
  if (unread.length > 0) {
    for (const name of sessions) {
      if (map.has(name)) continue;
      const root = cache.lastPrepared(join(cwdDir, name, 'chat_history.jsonl'))?.sessionId;
      if (root && root !== name && sessions.has(root)) map.set(name, join(cwdDir, root));
    }
  }
  const parents = { map, incomplete: unread.length > 0 };
  parentMapMemo.set(cwdDir, { fp, ...parents, denied: unread.filter((path) => !isAccessible(path)) });
  return parents;
}

export function parentSessionDirOf(path: string): string | null {
  const sessionDir = dirname(path);
  const parent = childParentMap(dirname(sessionDir)).map.get(basename(sessionDir));
  return parent && existsSync(parent) ? parent : null;
}

export function rootSessionDirOf(path: string): string {
  const sessionDir = dirname(path);
  const seen = new Set([sessionDir]);
  let root = sessionDir;
  for (;;) {
    const parent = parentSessionDirOf(join(root, 'chat_history.jsonl'));
    if (!parent) return root;
    if (seen.has(parent)) return sessionDir;
    seen.add(parent);
    root = parent;
  }
}

export interface GrokSubagentMeta {
  childId: string;
  agentType: string;
  description: string;
}

export function subagentMetas(sessionDir: string): GrokSubagentMeta[] {
  const subDir = join(sessionDir, 'subagents');
  let ids: string[];
  try {
    ids = readdirSync(subDir);
  } catch {
    return [];
  }
  const out: GrokSubagentMeta[] = [];
  for (const id of ids) {
    try {
      const meta = rec(JSON.parse(readFileSync(join(subDir, id, 'meta.json'), 'utf8')));
      out.push({
        childId: str(meta.child_session_id) || id,
        agentType: str(meta.subagent_type),
        description: str(meta.description),
      });
    } catch {}
  }
  return out;
}

interface TurnOverlay {
  startMs?: number;
  endMs?: number;
  usage?: MessageUsage;
}

// Grok includes cached reads in its input total.
export function splitUsage(raw: unknown): MessageUsage {
  const u = rec(raw);
  const cacheRead = num(u.cachedReadTokens);
  return {
    input_tokens: Math.max(0, num(u.inputTokens) - cacheRead),
    output_tokens: num(u.outputTokens),
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: 0,
  };
}

interface UpdatesOverlay {
  toolCallTs: Map<string, number>;
  mcpTargets: Map<string, string>;
  turns: TurnOverlay[];
}

function parseUpdates(path: string): UpdatesOverlay {
  const overlay: UpdatesOverlay = { toolCallTs: new Map(), mcpTargets: new Map(), turns: [] };
  const lines = readJsonl(path);
  if (!lines) return overlay;

  const turn = (i: number): TurnOverlay => (overlay.turns[i] ??= {});
  let userChunks = 0;
  let completed = 0;
  let prevWasUserChunk = false;

  for (const line of lines) {
    const params = rec(line.params);
    const update = rec(params.update);
    const kind = str(update.sessionUpdate);
    const ms = num(rec(params._meta).agentTimestampMs) || num(line.timestamp) * 1000;
    if (kind !== 'user_message_chunk') prevWasUserChunk = false;

    switch (kind) {
      case 'user_message_chunk': {
        const metaIdx = rec(update._meta).promptIndex;
        const idx = typeof metaIdx === 'number' ? metaIdx : prevWasUserChunk ? userChunks - 1 : userChunks;
        if (!prevWasUserChunk) userChunks = idx + 1;
        prevWasUserChunk = true;
        if (ms) turn(idx).startMs ??= ms;
        break;
      }
      case 'tool_call': {
        const id = str(update.toolCallId);
        if (id && ms && !overlay.toolCallTs.has(id)) overlay.toolCallTs.set(id, ms);
        break;
      }
      case 'tool_call_update': {
        const id = str(update.toolCallId);
        const out = rec(update.rawOutput);
        const server = str(out.server_name);
        const tool = str(out.tool_name);
        if (id && out.type === 'MCP' && server && tool) overlay.mcpTargets.set(id, mcpToolName(server, tool));
        break;
      }
      case 'turn_completed': {
        const t = turn(completed++);
        if (ms) t.endMs = ms;
        t.usage = splitUsage(update.usage);
        break;
      }
      default:
        break;
    }
  }
  return overlay;
}

export function stripUserQuery(text: string): string {
  const cleaned = text.replace(/<image_files>[\s\S]*?<\/image_files>\s*/g, '');
  const m = /^\s*<user_query>\n?([\s\S]*?)\n?<\/user_query>\s*$/.exec(cleaned);
  return m?.[1] ?? cleaned;
}

function imageBlock(part: Record<string, unknown>): ContentBlock | null {
  const m = /^data:([^;,]+);base64,(.+)$/.exec(str(part.url));
  if (!m?.[1] || !m[2]) return null;
  return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
}

function userBlocks(content: unknown): ContentBlock[] {
  if (typeof content === 'string') {
    const text = stripUserQuery(content);
    return text ? [{ type: 'text', text }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: ContentBlock[] = [];
  for (const c of content) {
    const part = rec(c);
    if (str(part.type) === 'text') {
      const text = stripUserQuery(str(part.text));
      if (text) out.push({ type: 'text', text });
    } else if (str(part.type) === 'image') {
      const img = imageBlock(part);
      if (img) out.push(img);
    }
  }
  return out;
}

// Grok qualifies a tool as `server__tool` and admits no name with a second `__`.
function qualifiedMcpName(name: string): string | undefined {
  const at = name.indexOf('__');
  return at > 0 && at + 2 < name.length ? mcpToolName(name.slice(0, at), name.slice(at + 2)) : undefined;
}

function toolUseBlock(
  raw: Record<string, unknown>,
  agentTypeByDescription: Map<string, string>,
  mcpTargets: Map<string, string>,
): ContentBlock {
  const id = str(raw.id);
  const name = str(raw.name);
  let args: Record<string, unknown>;
  try {
    args = rec(JSON.parse(str(raw.arguments) || '{}'));
  } catch {
    return { type: 'tool_use', id, name, input: { arguments: str(raw.arguments) } };
  }
  switch (name) {
    case 'read_file':
    case 'hashline_read':
      return {
        type: 'tool_use',
        id,
        name: 'Read',
        input: {
          file_path: str(args.target_file) || str(args.file_path),
          ...(args.offset !== undefined ? { offset: args.offset } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        },
      };
    case 'write':
      return {
        type: 'tool_use',
        id,
        name: 'Write',
        input: { file_path: str(args.file_path), content: str(args.content) },
      };
    case 'search_replace':
    case 'hashline_edit':
      return {
        type: 'tool_use',
        id,
        name: 'Edit',
        input: {
          file_path: str(args.file_path) || str(args.target_file),
          old_string: str(args.old_string),
          new_string: str(args.new_string),
          ...(args.replace_all !== undefined ? { replace_all: args.replace_all } : {}),
        },
      };
    case 'run_terminal_command':
      return {
        type: 'tool_use',
        id,
        name: 'Bash',
        input: {
          command: str(args.command),
          description: str(args.description),
          ...(args.timeout !== undefined ? { timeout: args.timeout } : {}),
        },
      };
    case 'grep':
      return { type: 'tool_use', id, name: 'Grep', input: args };
    case 'list_dir':
      return {
        type: 'tool_use',
        id,
        name: 'LS',
        input: { path: str(args.target_directory) || str(args.path) },
      };
    case 'web_search':
      return { type: 'tool_use', id, name: 'WebSearch', input: args };
    case 'web_fetch':
      return { type: 'tool_use', id, name: 'WebFetch', input: args };
    case 'todo_write':
      return { type: 'tool_use', id, name: 'TodoWrite', input: args };
    case 'skill':
      return { type: 'tool_use', id, name: 'Skill', input: args };
    case 'use_tool': {
      const { tool_name, ...rest } = args;
      // The `{ file }` form keeps the target in that file; only updates.jsonl repeats it.
      const target = qualifiedMcpName(str(tool_name)) ?? mcpTargets.get(id);
      if (!target) return { type: 'tool_use', id, name, input: args };
      return { type: 'tool_use', id, name: target, input: mcpToolInput(rest, 'tool_input') };
    }
    case 'spawn_subagent': {
      const description = str(args.description);
      return {
        type: 'tool_use',
        id,
        name: 'Task',
        input: {
          description,
          subagent_type: agentTypeByDescription.get(description) ?? '',
          prompt: str(args.prompt),
        },
      };
    }
    default:
      return { type: 'tool_use', id, name: mcpTargets.get(id) ?? name, input: args };
  }
}

export function parseGrokSession(path: string): GrokSession | null {
  const chat = readJsonl(path);
  if (!chat) return null;
  const sessionDir = dirname(path);
  const summary = readSummary(sessionDir);
  const ownId = basename(sessionDir) || summary.id || path;

  const rootDir = rootSessionDirOf(path);
  const isSidechain = rootDir !== sessionDir;
  const sessionId = isSidechain ? basename(rootDir) : ownId;

  // A new run waits until its parent can be read, or it would stay a session of its own.
  const parentHidden = !isSidechain && summary.isSubagent && childParentMap(dirname(sessionDir)).incomplete;
  if (parentHidden && !cache.lastPrepared(path)) return null;

  const overlay = parseUpdates(join(sessionDir, 'updates.jsonl'));
  const agentTypeByDescription = new Map<string, string>();
  for (const meta of subagentMetas(sessionDir)) {
    if (meta.description) agentTypeByDescription.set(meta.description, meta.agentType);
  }

  const cwd = summary.cwd;
  const events: (UserEvent | AssistantEvent)[] = [];
  let seq = 0;
  let prevUuid: string | null = null;
  const nextUuid = (): string => `${ownId}-${seq++}`;

  let clockMs = Date.parse(summary.createdAt) || 0;
  const tick = (anchorMs?: number): string => {
    if (anchorMs && anchorMs > clockMs) clockMs = anchorMs;
    return clockMs ? new Date(clockMs).toISOString() : '';
  };

  let thinking: ContentBlock[] = [];
  let currentTurn = -1;
  const lastAssistantIdxByTurn = new Map<number, number>();

  let toolResults: ContentBlock[] = [];
  const flushToolResults = (): void => {
    if (toolResults.length === 0) return;
    const uuid = nextUuid();
    events.push({
      uuid,
      parentUuid: prevUuid,
      sessionId,
      timestamp: tick(),
      cwd,
      isSidechain,
      type: 'user',
      message: { role: 'user', content: toolResults },
    } as UserEvent);
    prevUuid = uuid;
    toolResults = [];
  };

  const pushAssistant = (content: ContentBlock[], model: string): void => {
    const uuid = nextUuid();
    const callTimes = content
      .map((b) => (b.type === 'tool_use' ? overlay.toolCallTs.get(b.id) : undefined))
      .filter((t): t is number => typeof t === 'number');
    const hasTools = content.some((b) => b.type === 'tool_use');
    const anchor = callTimes.length
      ? Math.min(...callTimes)
      : !hasTools
        ? overlay.turns[currentTurn]?.endMs
        : undefined;
    events.push({
      uuid,
      parentUuid: prevUuid,
      sessionId,
      timestamp: tick(anchor),
      cwd,
      isSidechain,
      type: 'assistant',
      message: { role: 'assistant', model, content },
    } as AssistantEvent);
    prevUuid = uuid;
    lastAssistantIdxByTurn.set(currentTurn, events.length - 1);
  };

  let lastModel = '';
  for (const raw of chat as GrokChatLine[]) {
    switch (str(raw.type)) {
      case 'user': {
        if (typeof raw.prompt_index !== 'number') break;
        flushToolResults();
        currentTurn = raw.prompt_index as number;
        const uuid = nextUuid();
        events.push({
          uuid,
          parentUuid: prevUuid,
          sessionId,
          timestamp: tick(overlay.turns[currentTurn]?.startMs),
          cwd,
          isSidechain,
          type: 'user',
          message: { role: 'user', content: userBlocks(raw.content) },
        } as UserEvent);
        prevUuid = uuid;
        break;
      }
      case 'reasoning': {
        const parts = Array.isArray(raw.summary) ? raw.summary : [];
        for (const p of parts) {
          const text = str(rec(p).text);
          if (text) thinking.push({ type: 'thinking', thinking: text });
        }
        break;
      }
      case 'assistant': {
        flushToolResults();
        const content: ContentBlock[] = [...thinking];
        thinking = [];
        const text = str(raw.content);
        if (text) content.push({ type: 'text', text });
        const calls = Array.isArray(raw.tool_calls) ? raw.tool_calls : [];
        for (const c of calls) content.push(toolUseBlock(rec(c), agentTypeByDescription, overlay.mcpTargets));
        lastModel = str(raw.model_id) || lastModel;
        pushAssistant(content, str(raw.model_id));
        break;
      }
      case 'tool_result': {
        const text = str(raw.content);
        toolResults.push({
          type: 'tool_result',
          tool_use_id: str(raw.tool_call_id),
          content: text ? [{ type: 'text', text }] : [],
        });
        break;
      }
      default:
        break;
    }
  }
  flushToolResults();
  if (thinking.length > 0) pushAssistant(thinking, lastModel);

  const last = events[events.length - 1];
  const updatedMs = Date.parse(summary.updatedAt) || 0;
  if (last && updatedMs > clockMs) last.timestamp = new Date(updatedMs).toISOString();

  for (const [turnIdx, eventIdx] of lastAssistantIdxByTurn) {
    const usage = overlay.turns[turnIdx]?.usage;
    if (usage) (events[eventIdx] as AssistantEvent).message.usage = usage;
  }

  return { sessionId, ownId, isSidechain, cwd, title: summary.title, events };
}

export function toCanonicalRows(session: GrokSession, filePath: string): CanonicalRow[] {
  return session.events.map((e) =>
    messageRow(e, {
      file_path: filePath,
      session_id: session.sessionId,
      cwd: session.cwd,
      is_sidechain: session.isSidechain,
      tool_error_count: null,
      tool_error_text: null,
      title: session.isSidechain ? '' : session.title,
    }),
  );
}
