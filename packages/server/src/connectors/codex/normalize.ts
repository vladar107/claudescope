import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type {
  AssistantEvent,
  ContentBlock,
  MessageUsage,
  SystemEvent,
  ToolUseBlock,
  UserEvent,
} from '@claudescope/shared';
import { codexSessionsDir } from '../../settings.js';
import { mcpToolName, nestedToolNamesCsv } from '../tool-names.js';
import { compactionRow, messageRow, usageOnlyRow, type CanonicalRow } from '../canonical.js';
import { segmentsUnder } from '../sync-files.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { isAccessible, listDir, statSource } from '../source-files.js';
import type { ReportUnreadable } from '../types.js';
import { num, rec, str } from '../json.js';
import { parseApplyPatch, patchFileStatus, patchFileToolUse } from '../v4a-patch.js';
import { isCodexRefusalOutput } from './refusals.js';

interface CodexLine {
  type?: string;
  payload?: Record<string, unknown>;
  timestamp?: string;
}

export type CodexEvent = UserEvent | AssistantEvent | SystemEvent;

export interface CodexSession {
  sessionId: string;
  indexSessionId: string;
  isSidechain: boolean;
  agentRole?: string;
  agentPath?: string;
  parentThreadId?: string;
  cwd: string;
  gitBranch?: string;
  modelProvider?: string;
  events: CodexEvent[];
  spawnedAgents: Map<string, { description: string; agentType: string; toolUseId: string }>;
  nestedMcpCalls: Map<string, string[]>;
  forkedFrom: string | null;
  copiedUuids: Set<string>;
  usageIds: Map<unknown, string>;
}

interface CodexUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  speed?: string;
  [k: string]: number | string | undefined;
}
const zeroUsage = (): CodexUsage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
});

export interface RolloutFile {
  path: string;
  mtimeMs: number;
  size: number;
}

interface RolloutList {
  files: RolloutFile[];
  /** What could not be listed, so that a rollout may be missing. */
  unreadable: string[];
}

const cache = ndjsonCache('codex');
const lastRollouts = new Map<string, RolloutList>();

export function listRollouts(rootPath: string, unreadable?: ReportUnreadable): RolloutFile[] {
  return walkRollouts(rootPath, unreadable).files;
}

function walkRollouts(rootPath: string, unreadable?: ReportUnreadable): RolloutList {
  const out: RolloutList = { files: [], unreadable: [] };
  const report = (path: string): void => {
    out.unreadable.push(path);
    unreadable?.(path);
  };
  const walk = (dir: string): void => {
    for (const entry of listDir(dir, report)) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        const st = statSource(full, report);
        if (st) out.files.push({ path: full, ...st });
      }
    }
  };
  walk(rootPath);
  for (const key of [...lastRollouts.keys()]) {
    if (isWithin(rootPath, key) || isWithin(key, rootPath)) {
      lastRollouts.delete(key);
      ctxCache.delete(key);
    }
  }
  lastRollouts.set(rootPath, out);
  return out;
}

const isWithin = (root: string, path: string): boolean => segmentsUnder(root, path) !== null;

function rootOf(filePath: string): string {
  let best: string | null = null;
  for (const root of [...lastRollouts.keys(), codexSessionsDir()]) {
    if (isWithin(root, filePath) && (best === null || root.length > best.length)) best = root;
  }
  if (best !== null) return best;
  const m = dirname(filePath).match(/^(.*)[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}$/);
  return m?.[1] || codexSessionsDir();
}

/** Null when the file could not be read. */
function firstLine(path: string): string | null {
  const CHUNK = 64 * 1024;
  const CAP = 1024 * 1024;
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(CHUNK);
    let acc = '';
    let pos = 0;
    while (pos < CAP) {
      const n = readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      acc += buf.toString('utf8', 0, n);
      const nl = acc.indexOf('\n');
      if (nl >= 0) return acc.slice(0, nl);
      pos += n;
    }
    return acc;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

interface CodexContext {
  parents: Map<string, string>;
  paths: Map<string, string>;
  /** Threads that are known to have no parent, whether their rollout can be read or not. */
  roots: Set<string>;
  unread: Set<string>;
  /** Whether a rollout that is not in `paths` may still be there. */
  incomplete: boolean;
}

// Access can come back without a change of time or size, which the fingerprint would miss.
const ctxCache = new Map<string, { fp: string; ctx: CodexContext; denied: string[] }>();

function fingerprint({ files, unreadable }: RolloutList): string {
  return [...files.map((f) => `${f.path}:${f.mtimeMs}:${f.size}`), ...unreadable].sort().join('|');
}

export function getCodexContext(filePath: string): CodexContext {
  const root = rootOf(filePath);
  const rollouts = lastRollouts.get(root) ?? walkRollouts(root);
  const fp = fingerprint(rollouts);
  const cached = ctxCache.get(root);
  if (cached && cached.fp === fp && !cached.denied.some(isAccessible)) return cached.ctx;
  const parents = new Map<string, string>();
  const paths = new Map<string, string>();
  const roots = new Set<string>();
  const unread = new Set<string>();
  const denied: string[] = [];
  for (const f of rollouts.files) {
    const line = firstLine(f.path);
    if (line === null) {
      const threadId = sessionIdFromPath(f.path);
      const sessionId = cache.lastPrepared(f.path)?.sessionId;
      unread.add(threadId);
      if (sessionId) roots.add(sessionId);
      if (sessionId && sessionId !== threadId) parents.set(threadId, sessionId);
      if (!isAccessible(f.path)) denied.push(f.path);
      continue;
    }
    let meta: Record<string, unknown>;
    try {
      meta = rec(rec(JSON.parse(line)).payload);
    } catch {
      continue;
    }
    const id = str(meta.id) || str(meta.session_id);
    if (id) paths.set(id, f.path);
    if (str(meta.thread_source) !== 'subagent') continue;
    const spawn = rec(rec(rec(meta.source).subagent).thread_spawn);
    const parent = str(spawn.parent_thread_id);
    if (id && parent) parents.set(id, parent);
    if (parent && spawn.depth === 1) roots.add(parent);
  }
  const ctx = { parents, paths, roots, unread, incomplete: rollouts.unreadable.length > 0 };
  ctxCache.set(root, { fp, ctx, denied });
  // The timeline has no fingerprint of its own, so it must expire with the rollout list.
  parentModelCache.clear();
  return ctx;
}

export function rootThreadId(id: string, parents: Map<string, string>): string {
  let cur = id;
  const guard = new Set<string>();
  while (parents.has(cur) && !guard.has(cur)) {
    guard.add(cur);
    cur = parents.get(cur)!;
  }
  return cur;
}

const isHidden = (ctx: CodexContext, threadId: string): boolean =>
  ctx.unread.has(threadId) || (ctx.incomplete && !ctx.paths.has(threadId));

/** Null when a rollout between the subagent and its session cannot be read, and the subagent was never indexed. */
function subagentSessionId(path: string, parentId: string): string | null {
  const ctx = getCodexContext(path);
  const root = rootThreadId(parentId, ctx.parents);
  if (!isHidden(ctx, root)) return root;
  return cache.lastPrepared(path)?.sessionId ?? (ctx.roots.has(root) ? root : null);
}

// Codex repeats the previous call's usage when the running total stays flat.
function repeatsPreviousTotal(info: Record<string, unknown> | null, prev: { total: string | null }): boolean {
  const total = info?.total_token_usage ? JSON.stringify(info.total_token_usage) : null;
  const repeated = total !== null && total === prev.total;
  prev.total = total;
  return repeated;
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function turnIdOf(line: CodexLine): string {
  const pl = line.payload ?? {};
  const startsTurn = line.type === 'turn_context' || (line.type === 'event_msg' && pl.type === 'task_started');
  return startsTurn ? str(pl.turn_id) : '';
}

// A fork rewrites the copied records' timestamps but keeps their turn ids. Both ids are
// UUIDv7, so a turn older than the fork's own thread id was copied.
function copiedPrefixLength(lines: CodexLine[], meta: Record<string, unknown>): number {
  const threadId = str(meta.id);
  if (!str(meta.forked_from_id) || !UUID_V7.test(threadId)) return 0;
  let copiedTurns = false;
  for (const [i, line] of lines.entries()) {
    const turnId = turnIdOf(line);
    if (!UUID_V7.test(turnId)) continue;
    if (turnId > threadId) return i;
    copiedTurns = true;
  }
  return copiedTurns ? lines.length : 0;
}

// Copies keep both the turn id and the running total, so they share the original's key.
// Other id shapes (`rollout-2`) repeat across unrelated sessions.
function usageId(turnId: string, info: Record<string, unknown> | null): string | null {
  const total = rec(info?.total_token_usage).total_tokens;
  return UUID_V7.test(turnId) && typeof total === 'number' ? `${turnId}:${total}` : null;
}

interface ParentModelPoint {
  ts: string;
  model: string;
}

const parentModelCache = new Map<string, ParentModelPoint[]>();

function parentModelTimeline(parentPath: string): ParentModelPoint[] {
  const cached = parentModelCache.get(parentPath);
  if (cached) return cached;
  const points: ParentModelPoint[] = [];
  let raw: string;
  try {
    raw = readFileSync(parentPath, 'utf8');
  } catch {
    parentModelCache.set(parentPath, points);
    return points;
  }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let parsed: CodexLine;
    try {
      parsed = JSON.parse(t) as CodexLine;
    } catch {
      continue;
    }
    if (parsed.type !== 'turn_context') continue;
    const model = str((parsed.payload ?? {}).model);
    if (model) points.push({ ts: str(parsed.timestamp), model });
  }
  parentModelCache.set(parentPath, points);
  return points;
}

function parentModelAt(parentPath: string, ts: string): string | null {
  const points = parentModelTimeline(parentPath);
  if (points.length === 0) return null;
  let best: string | null = null;
  for (const p of points) {
    if (p.ts > ts) break;
    best = p.model;
  }
  return best ?? points[0]!.model;
}

export function parseGuardianRollout(path: string): CanonicalRow[] | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const lines: CodexLine[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      lines.push(JSON.parse(t) as CodexLine);
    } catch {}
  }

  const meta = lines.find((l) => l.type === 'session_meta')?.payload ?? {};
  const subagentSource = rec(rec(meta.source).subagent);
  if (str(subagentSource.other) !== 'guardian') return null;

  const sessionId = str(meta.id) || str(meta.session_id) || sessionIdFromPath(path);
  const cwd = str(meta.cwd);
  const parentThreadId = str(meta.parent_thread_id) || undefined;
  const ctx = getCodexContext(path);
  // Its cost comes from the parent's model, and is stored for good.
  if (parentThreadId && isHidden(ctx, parentThreadId)) return null;
  const indexSessionId = parentThreadId ? subagentSessionId(path, parentThreadId) : sessionId;
  if (indexSessionId === null) return null;
  const parentPath = parentThreadId ? ctx.paths.get(parentThreadId) : undefined;
  const modelProvider = str(meta.model_provider) || undefined;

  const rows: CanonicalRow[] = [];
  let model = '';
  let seq = 0;
  let turnId = '';
  const copiedLength = copiedPrefixLength(lines, meta);
  const lastTotal = { total: null as string | null };
  for (const [i, line] of lines.entries()) {
    turnId = turnIdOf(line) || turnId;
    if (line.type === 'turn_context') {
      model = str((line.payload ?? {}).model) || model;
      continue;
    }
    if (line.type !== 'event_msg' || str((line.payload ?? {}).type) !== 'token_count') continue;
    const info = (line.payload ?? {}).info as Record<string, unknown> | null;
    const last = (info?.last_token_usage ?? null) as Record<string, unknown> | null;
    if (repeatsPreviousTotal(info, lastTotal) || !last) continue;
    const input = num(last.input_tokens);
    const cached = num(last.cached_input_tokens);
    const ts = str(line.timestamp);
    rows.push(
      usageOnlyRow({
        file_path: path,
        session_id: indexSessionId,
        cwd,
        is_sidechain: true,
        uuid: `${sessionId}-guardian-${seq++}`,
        ts,
        model: model || null,
        provider: modelProvider ?? null,
        pricing_model: parentPath ? parentModelAt(parentPath, ts) : null,
        input_tokens: Math.max(0, input - cached),
        output_tokens: num(last.output_tokens),
        cache_read_tokens: cached,
        message_id: usageId(turnId, info),
        forked_from_session_id: i < copiedLength ? str(meta.forked_from_id) : null,
      }),
    );
  }
  return rows;
}

export function subagentLabel(prompt: string): string {
  const line = prompt.trim().split('\n')[0]?.trim() ?? '';
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

function stripImagePlaceholders(text: string): string {
  return text.replace(/<\/?image\b[^>]*>/gi, '').trim();
}

function messageBlocks(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) return [];
  const out: ContentBlock[] = [];
  for (const c of content) {
    if (!c || typeof c !== 'object') continue;
    const item = c as Record<string, unknown>;
    const t = str(item.type);
    if (t === 'input_image' || t === 'output_image') {
      const url = str(item.image_url);
      if (url) out.push({ type: 'image', source: { type: 'url', url } });
    } else {
      const text = stripImagePlaceholders(str(item.text));
      if (text) out.push({ type: 'text', text });
    }
  }
  return out;
}

function argsRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function quoteArg(v: unknown): string {
  const s = str(v);
  return s === '' || /[\s'"\\]/.test(s) ? JSON.stringify(s) : s;
}

const SHELL_TOOLS = new Set(['exec_command', 'shell', 'local_shell', 'container.exec']);

function codexToolUse(name: string, input: unknown, id: string): ToolUseBlock {
  if (SHELL_TOOLS.has(name)) {
    const args = argsRecord(input);
    const action = argsRecord(args.action);
    const raw = args.cmd || args.command || action.command;
    const command = Array.isArray(raw) ? raw.map(quoteArg).join(' ') : str(raw);
    if (command) return { type: 'tool_use', id, name: 'Bash', input: { command } };
  }
  if (name === 'spawn_agent') {
    const args = argsRecord(input);
    const taskName = str(args.task_name);
    const message = str(args.message);
    if (taskName || message) {
      return {
        type: 'tool_use',
        id,
        name: 'Task',
        input: {
          description: taskName || subagentLabel(message),
          subagent_type: str(args.agent_type),
          ...(message ? { prompt: message } : {}),
        },
      };
    }
  }
  return { type: 'tool_use', id, name, input };
}

function toolOutputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output
      .map((item) => {
        const obj = rec(item);
        const type = str(obj.type);
        if (['text', 'input_text', 'output_text'].includes(type) && typeof obj.text === 'string') {
          return obj.text;
        }
        try {
          return JSON.stringify(item, null, 2);
        } catch {
          return String(item);
        }
      })
      .join('');
  }
  try {
    return JSON.stringify(output, null, 2) ?? String(output);
  } catch {
    return String(output);
  }
}

const EXEC_ENVELOPE_RE =
  /^Chunk ID: [^\n]*\nWall time: [^\n]*\nProcess exited with code (-?\d+)\n(?:[^\n]*\n)*?Output:\n?([\s\S]*)$/;

function execExitCode(output: string): number | null {
  const m = output.match(EXEC_ENVELOPE_RE);
  return m ? Number(m[1]) : null;
}

function stripExecEnvelope(output: string): string {
  const m = output.match(EXEC_ENVELOPE_RE);
  if (!m) return output;
  return Number(m[1]) === 0 ? m[2]! : output;
}

const CUSTOM_ENVELOPE_RE = /^Exit code: (-?\d+)\nWall time: [^\n]*\n(?:[^\n]*\n)*?Output:\n?([\s\S]*)$/;
const SCRIPT_ENVELOPE_RE = /^Script (completed|failed)\nWall time:? [^\n]*\nOutput:\n?([\s\S]*)$/;
const YIELD_RE = /^Script running with cell ID (\S+)/;

function stripCustomEnvelope(output: string): string {
  const m = output.match(CUSTOM_ENVELOPE_RE);
  if (!m) return output;
  return Number(m[1]) === 0 ? m[2]! : output;
}

interface JsToken {
  kind: 'identifier' | 'string' | 'punctuation';
  value: string;
}

const JS_IDENTIFIER_START = /[A-Za-z_$]/;
const JS_IDENTIFIER_PART = /[A-Za-z0-9_$]/;
const HEX = /^[0-9a-f]+$/i;

function readJsString(
  source: string,
  start: number,
): { value: string; end: number } | null {
  const quote = source[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;

  let value = '';
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === quote) return { value, end: i + 1 };
    if (quote === '`' && ch === '$' && source[i + 1] === '{') return null;
    if (ch === '\n' || ch === '\r') {
      if (quote !== '`') return null;
      value += ch;
      i += 1;
      continue;
    }
    if (ch !== '\\') {
      value += ch;
      i += 1;
      continue;
    }

    i += 1;
    if (i >= source.length) return null;
    const escaped = source[i++]!;
    if (escaped === '\n') continue;
    if (escaped === '\r') {
      if (source[i] === '\n') i += 1;
      continue;
    }
    const simple: Record<string, string> = {
      n: '\n',
      r: '\r',
      t: '\t',
      b: '\b',
      f: '\f',
      v: '\v',
      '\\': '\\',
      '"': '"',
      "'": "'",
      '`': '`',
    };
    if (escaped in simple) {
      value += simple[escaped]!;
      continue;
    }
    if (escaped === '0') {
      if (/[0-9]/.test(source[i] ?? '')) return null;
      value += '\0';
      continue;
    }
    if (escaped === 'x') {
      const digits = source.slice(i, i + 2);
      if (digits.length !== 2 || !HEX.test(digits)) return null;
      value += String.fromCharCode(Number.parseInt(digits, 16));
      i += 2;
      continue;
    }
    if (escaped === 'u') {
      if (source[i] === '{') {
        const end = source.indexOf('}', i + 1);
        if (end < 0) return null;
        const digits = source.slice(i + 1, end);
        const point = Number.parseInt(digits, 16);
        if (!digits || !HEX.test(digits) || point > 0x10ffff) return null;
        value += String.fromCodePoint(point);
        i = end + 1;
      } else {
        const digits = source.slice(i, i + 4);
        if (digits.length !== 4 || !HEX.test(digits)) return null;
        value += String.fromCharCode(Number.parseInt(digits, 16));
        i += 4;
      }
      continue;
    }
    value += escaped;
  }
  return null;
}

// Guessing at dynamic JavaScript could report edits that never ran.
function staticJsTokens(source: string): JsToken[] | null {
  const tokens: JsToken[] = [];
  let i = 0;
  let braceDepth = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i + 2);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 2;
      continue;
    }
    if (ch === '/') return null;
    if (ch === '"' || ch === "'" || ch === '`') {
      const parsed = readJsString(source, i);
      if (!parsed) return null;
      tokens.push({ kind: 'string', value: parsed.value });
      i = parsed.end;
      continue;
    }
    if (JS_IDENTIFIER_START.test(ch)) {
      const start = i++;
      while (i < source.length && JS_IDENTIFIER_PART.test(source[i]!)) i += 1;
      tokens.push({
        kind: 'identifier',
        value: source.slice(start, i),
      });
      continue;
    }
    if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth < 0) return null;
    }
    tokens.push({ kind: 'punctuation', value: ch });
    if (ch === '{') braceDepth += 1;
    i += 1;
  }
  return braceDepth === 0 ? tokens : null;
}

function nestedApplyPatch(source: string): string | null {
  const tokens = staticJsTokens(source);
  if (!tokens) return null;
  const values = tokens.map((token) => token.value);

  if (
    tokens.length === 11 &&
    values.join('\0') ===
      ['text', '(', 'await', 'tools', '.', 'apply_patch', '(', tokens[7]!.value, ')', ')', ';'].join('\0') &&
    tokens[7]!.kind === 'string'
  ) {
    return tokens[7]!.value;
  }

  if (
    tokens.length === 16 &&
    tokens[1]!.kind === 'identifier' &&
    tokens[3]!.kind === 'string' &&
    tokens[12]!.kind === 'identifier' &&
    tokens[1]!.value === tokens[12]!.value &&
    values.join('\0') ===
      [
        'const', tokens[1]!.value, '=', tokens[3]!.value, ';',
        'text', '(', 'await', 'tools', '.', 'apply_patch', '(', tokens[12]!.value, ')', ')', ';',
      ].join('\0')
  ) {
    return tokens[3]!.value;
  }
  return null;
}

function sessionIdFromPath(path: string): string {
  const m = basename(path).match(/rollout-.*-([0-9a-f-]{36})\.jsonl$/i);
  return m?.[1] ?? basename(path).replace(/\.jsonl$/, '');
}

export function parseRollout(path: string): CodexSession | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const lines: CodexLine[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      lines.push(JSON.parse(t) as CodexLine);
    } catch {}
  }

  const meta = lines.find((l) => l.type === 'session_meta')?.payload ?? {};
  const subagentSource = rec(rec(meta.source).subagent);
  if (str(subagentSource.other) === 'guardian') {
    return null;
  }
  const sessionId = str(meta.id) || sessionIdFromPath(path);
  const cwd = str(meta.cwd);
  const git = meta.git as Record<string, unknown> | undefined;
  const gitBranch = git ? str(git.branch) || str(git.ref) || undefined : undefined;
  const modelProvider = str(meta.model_provider) || undefined;

  let indexSessionId = sessionId;
  let isSidechain = false;
  let agentRole: string | undefined;
  let agentPath: string | undefined;
  let parentThreadId: string | undefined;
  if (str(meta.thread_source) === 'subagent') {
    const spawn = rec(subagentSource.thread_spawn);
    const parentId = str(spawn.parent_thread_id);
    agentRole = str(spawn.agent_role) || undefined;
    agentPath = str(spawn.agent_path) || undefined;
    parentThreadId = parentId || undefined;
    if (parentId) {
      isSidechain = true;
      const root = subagentSessionId(path, parentId);
      if (root === null) return null;
      indexSessionId = root;
    }
  }

  const events: CodexEvent[] = [];
  let seq = 0;
  let wsSeq = 0;
  let prevUuid: string | null = null;
  let model = '';
  let serviceTier: string | undefined;

  const pendingSpawns = new Map<string, {
    block: ToolUseBlock;
    description: string;
    agentType: string;
  }>();
  const spawnedAgents = new Map<string, {
    description: string;
    agentType: string;
    toolUseId: string;
  }>();
  const patchFanout = new Map<string, {
    blocks: ToolUseBlock[];
    statuses: string[];
    passthroughName: string;
    passthroughInput: Record<string, unknown>;
    requiresExecSuccess: boolean;
  }>();
  const openExecCalls: string[] = [];
  const runningExecs: string[] = [];
  const execByCell = new Map<string, string>();
  const cellByWait = new Map<string, string>();
  const nestedMcpCalls = new Map<string, string[]>();
  const copiedLength = copiedPrefixLength(lines, meta);
  const copiedUuids = new Set<string>();
  const usageIds = new Map<unknown, string>();
  let copying = copiedLength > 0;
  let ownUsage: CodexUsage | null = null;
  let turnId = '';

  let side: 'assistant' | 'user' | null = null;
  let blocks: ContentBlock[] = [];
  let turnTs = '';
  const usageRef: { current: CodexUsage | null } = { current: null };
  const lastTotal = { total: null as string | null };

  const flush = (): void => {
    if (!side || blocks.length === 0) {
      side = null;
      blocks = [];
      return;
    }
    const uuid = `${sessionId}-${seq++}`;
    if (copying) copiedUuids.add(uuid);
    const base = { uuid, parentUuid: prevUuid, sessionId: indexSessionId, timestamp: turnTs, cwd, isSidechain };
    if (side === 'assistant') {
      const usage: MessageUsage = usageRef.current ?? zeroUsage();
      events.push({
        ...base,
        type: 'assistant',
        message: { role: 'assistant', model, content: blocks, usage },
      } as AssistantEvent);
    } else {
      events.push({
        ...base,
        type: 'user',
        message: { role: 'user', content: blocks },
      } as UserEvent);
    }
    prevUuid = uuid;
    side = null;
    blocks = [];
  };

  const open = (next: 'assistant' | 'user', ts: string): void => {
    if (side && side !== next) flush();
    if (!side) {
      side = next;
      turnTs = ts || turnTs;
      if (next === 'assistant') {
        usageRef.current = ownUsage ?? zeroUsage();
        ownUsage = null;
      }
    }
  };

  for (const [i, line] of lines.entries()) {
    if (copying && i === copiedLength) {
      flush();
      // Usage recorded before the fork's first own reply belongs to that reply.
      ownUsage = zeroUsage();
      usageRef.current = ownUsage;
      copying = false;
    }
    turnId = turnIdOf(line) || turnId;
    const ts = str(line.timestamp);
    const pl = line.payload ?? {};

    if (line.type === 'turn_context') {
      model = str(pl.model) || model;
      serviceTier = str(pl.service_tier) || serviceTier;
      continue;
    }

    if (line.type === 'event_msg' && pl.type === 'thread_settings_applied') {
      const tier = str(rec(pl.thread_settings).service_tier);
      if (tier) serviceTier = tier;
      continue;
    }

    if (line.type === 'event_msg' && pl.type === 'token_count') {
      const info = pl.info as Record<string, unknown> | null;
      const last = (info?.last_token_usage ?? null) as Record<string, unknown> | null;
      const acc = usageRef.current;
      const repeated = repeatsPreviousTotal(info, lastTotal);
      if (last && acc && !repeated) {
        const input = num(last.input_tokens);
        const cached = num(last.cached_input_tokens);
        acc.input_tokens += Math.max(0, input - cached);
        acc.output_tokens += num(last.output_tokens);
        acc.cache_read_input_tokens += cached;
        acc.speed = serviceTier === 'priority' ? 'fast' : undefined;
        const id = usageId(turnId, info);
        if (id && !usageIds.has(acc)) usageIds.set(acc, id);
      }
      continue;
    }

    if (line.type === 'compacted') {
      flush();
      const summary = str(pl.message);
      events.push({
        uuid: `${sessionId}-${seq++}`,
        parentUuid: prevUuid,
        sessionId: indexSessionId,
        timestamp: ts,
        cwd,
        isSidechain,
        type: 'system',
        subtype: 'compact_boundary',
        ...(summary ? { summary } : {}),
      } as SystemEvent);
      continue;
    }

    if (line.type === 'event_msg' && pl.type === 'item_completed') {
      const item = rec(pl.item);
      const execId = openExecCalls.at(-1) ?? runningExecs.at(-1);
      if (item.type === 'McpToolCall' && execId && str(item.server) && str(item.tool)) {
        const names = nestedMcpCalls.get(execId) ?? [];
        names.push(mcpToolName(str(item.server), str(item.tool)));
        nestedMcpCalls.set(execId, names);
      }
      continue;
    }

    if (line.type !== 'response_item') continue;
    const kind = str(pl.type);
    if (kind === 'compaction') continue;

    if (kind === 'message') {
      const role = str(pl.role);
      if (role === 'developer') continue;
      open(role === 'assistant' ? 'assistant' : 'user', ts);
      for (const b of messageBlocks(pl.content)) blocks.push(b);
    } else if (kind === 'reasoning') {
      open('assistant', ts);
      blocks.push({ type: 'thinking', thinking: '', signature: str(pl.encrypted_content) });
    } else if (kind === 'function_call') {
      open('assistant', ts);
      let input: unknown = {};
      try {
        input = JSON.parse(str(pl.arguments));
      } catch {
        input = { arguments: str(pl.arguments) };
      }
      const namespace = str(pl.namespace);
      const mcpServer = namespace.startsWith('mcp__') ? namespace.slice(5).replace(/__$/, '') : '';
      const block: ToolUseBlock = mcpServer
        ? { type: 'tool_use', id: str(pl.call_id), name: mcpToolName(mcpServer, str(pl.name)), input }
        : codexToolUse(str(pl.name), input, str(pl.call_id));
      const waitCell = str(pl.name) === 'wait' ? str(argsRecord(input).cell_id) : '';
      if (waitCell) cellByWait.set(str(pl.call_id), waitCell);
      if (str(pl.name) === 'spawn_agent' && block.name === 'Task') {
        const taskInput = block.input as { description: string; subagent_type: string };
        pendingSpawns.set(block.id, {
          block,
          description: taskInput.description,
          agentType: taskInput.subagent_type,
        });
      }
      blocks.push(block);
    } else if (kind === 'function_call_output') {
      open('user', ts);
      const callId = str(pl.call_id);
      const output = toolOutputText(pl.output);
      const waitedCell = cellByWait.get(callId);
      if (waitedCell !== undefined && !YIELD_RE.test(output)) {
        const execAt = runningExecs.lastIndexOf(execByCell.get(waitedCell) ?? '');
        if (execAt >= 0) runningExecs.splice(execAt, 1);
      }
      const spawn = pendingSpawns.get(callId);
      if (spawn) {
        try {
          const result = rec(JSON.parse(output));
          const agentId = str(result.agent_id);
          const taskName = str(result.task_name);
          const description = taskName || spawn.description;
          if (taskName) {
            const input = argsRecord(spawn.block.input);
            spawn.block.input = { ...input, description: taskName };
          }
          const linked = { description, agentType: spawn.agentType, toolUseId: callId };
          if (agentId) spawnedAgents.set(agentId, linked);
          if (taskName) spawnedAgents.set(taskName, linked);
        } catch {}
      }
      const exitCode = execExitCode(output);
      const isError = pl.is_error === true || (exitCode !== null && exitCode !== 0) || isCodexRefusalOutput(output);
      blocks.push({
        type: 'tool_result',
        tool_use_id: callId,
        content: stripExecEnvelope(output),
        ...(isError ? { is_error: true } : {}),
      });
    } else if (kind === 'custom_tool_call') {
      open('assistant', ts);
      const name = str(pl.name);
      const callId = str(pl.call_id);
      const raw = str(pl.input);
      if (name === 'exec') openExecCalls.push(callId);
      const nestedPatch = name === 'exec' ? nestedApplyPatch(raw) : null;
      const patch = name === 'apply_patch' ? raw : nestedPatch;
      const patchFiles = patch ? parseApplyPatch(patch) : [];
      if (patchFiles.length > 0) {
        const fanned = patchFiles.map((f, i) =>
          patchFileToolUse(f, patchFiles.length === 1 ? callId : `${callId}#${i}`),
        );
        for (const b of fanned) blocks.push(b);
        patchFanout.set(callId, {
          blocks: fanned,
          statuses: patchFiles.map(patchFileStatus),
          passthroughName: name,
          passthroughInput: { input: raw },
          requiresExecSuccess: nestedPatch !== null,
        });
      } else {
        blocks.push({ type: 'tool_use', id: callId, name, input: { input: raw } });
      }
    } else if (kind === 'custom_tool_call_output') {
      open('user', ts);
      const callId = str(pl.call_id);
      const output = toolOutputText(pl.output);
      const execAt = openExecCalls.lastIndexOf(callId);
      if (execAt >= 0) {
        openExecCalls.splice(execAt, 1);
        const cell = output.match(YIELD_RE)?.[1];
        if (cell) {
          runningExecs.push(callId);
          execByCell.set(cell, callId);
        }
      }
      const fan = patchFanout.get(callId);
      const exit = output.match(CUSTOM_ENVELOPE_RE);
      const script = output.match(SCRIPT_ENVELOPE_RE);
      const isError =
        pl.is_error === true ||
        (exit !== null && Number(exit[1]) !== 0) ||
        script?.[1] === 'failed' ||
        isCodexRefusalOutput(output);
      const execSucceeded = pl.is_error === false || script?.[1] === 'completed';
      const execFailed = pl.is_error === true || script?.[1] === 'failed';
      const shouldDemote = fan?.requiresExecSuccess
        ? execFailed || !execSucceeded
        : isError;
      if (fan && shouldDemote) {
        // Rejected patches must stay out of Files changed.
        for (const b of fan.blocks) {
          b.name = fan.passthroughName;
          b.input = fan.passthroughInput;
          blocks.push({ type: 'tool_result', tool_use_id: b.id, content: output, is_error: true });
        }
      } else if (fan?.requiresExecSuccess) {
        fan.blocks.forEach((b, i) =>
          blocks.push({ type: 'tool_result', tool_use_id: b.id, content: fan.statuses[i]! }),
        );
      } else if (fan && fan.blocks.length > 1) {
        fan.blocks.forEach((b, i) =>
          blocks.push({ type: 'tool_result', tool_use_id: b.id, content: fan.statuses[i]! }),
        );
      } else {
        blocks.push({
          type: 'tool_result',
          tool_use_id: callId,
          content: stripCustomEnvelope(output),
          ...(isError ? { is_error: true } : {}),
        });
      }
      patchFanout.delete(callId);
    } else if (kind === 'tool_search_call') {
      open('assistant', ts);
      blocks.push({ type: 'tool_use', id: str(pl.call_id), name: 'tool_search', input: rec(pl.arguments) });
    } else if (kind === 'tool_search_output') {
      open('user', ts);
      blocks.push({
        type: 'tool_result',
        tool_use_id: str(pl.call_id),
        content: JSON.stringify(pl.tools ?? [], null, 1),
      });
    } else if (kind === 'web_search_call') {
      open('assistant', ts);
      blocks.push({ type: 'tool_use', id: `${sessionId}-ws-${wsSeq++}`, name: 'web_search', input: rec(pl.action) });
    }
  }
  for (const fan of patchFanout.values()) {
    if (!fan.requiresExecSuccess) continue;
    for (const b of fan.blocks) {
      b.name = fan.passthroughName;
      b.input = fan.passthroughInput;
    }
  }
  flush();

  return {
    sessionId,
    indexSessionId,
    isSidechain,
    agentRole,
    agentPath,
    parentThreadId,
    cwd,
    gitBranch,
    modelProvider,
    events,
    spawnedAgents,
    nestedMcpCalls,
    forkedFrom: str(meta.forked_from_id) || null,
    copiedUuids,
    usageIds,
  };
}

export function toCanonicalRows(session: CodexSession, filePath: string): CanonicalRow[] {
  const identity = {
    file_path: filePath,
    session_id: session.indexSessionId,
    cwd: session.cwd,
    is_sidechain: session.isSidechain,
  };
  return session.events.map((e) => {
    if (e.type === 'system') return compactionRow(e, identity);
    const { content, usage } = e.message;
    const blocks = Array.isArray(content) ? content : [];
    return messageRow(e, {
      ...identity,
      git_branch: session.gitBranch ?? null,
      provider: e.type === 'assistant' ? (session.modelProvider ?? null) : null,
      cache_write_tokens: 0,
      speed: usage?.speed === 'fast' ? 'fast' : null,
      nested_tool_names: nestedToolNamesCsv(blocks, (b) =>
        b.type === 'tool_use' ? session.nestedMcpCalls.get(b.id) : undefined,
      ),
      message_id: session.usageIds.get(usage) ?? null,
      forked_from_session_id: session.copiedUuids.has(e.uuid) ? session.forkedFrom : null,
    });
  });
}
