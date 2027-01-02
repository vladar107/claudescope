import { dirname, join, resolve } from 'node:path';
import type {
  AssistantEvent,
  ContentBlock,
  MessageUsage,
  SystemEvent,
  ToolResultBlock,
  ToolUseBlock,
  UserEvent,
} from '@claudescope/shared';
import { codexSessionsDir } from '../../settings.js';
import { skillNamesCsv } from '../skill-names.js';
import { mcpToolName, nestedToolNamesCsv } from '../tool-names.js';
import { compactionRow, messageRow, usageOnlyRow, type CanonicalRow } from '../canonical.js';
import { segmentsUnder } from '../sync-files.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { changeMark, listDir } from '../source-files.js';
import type { ReportUnreadable } from '../types.js';
import { num, rec, str } from '../json.js';
import { subagentLabel } from '../subagent-label.js';
import { commandResultText } from '../tool-errors.js';
import { patchFileStatus, patchFileToolUse, type PatchFile } from '../v4a-patch.js';
import { codexClient } from './client.js';
import {
  bashToolUse,
  printedResult,
  recordedCommand,
  recordedResult,
  runningProcesses,
  type RecordedCommand,
} from './commands.js';
import { isRecordOf, patchedFiles, recordedFileChanges } from './file-changes.js';
import { isCodexRefusalOutput } from './refusals.js';
import {
  archiveDirOf,
  compressedRollout,
  firstLine,
  readRollout,
  rolloutName,
  sessionIdFromPath,
  statRollout,
  unarchivedPath,
} from './rollout-file.js';
import { namesCommand, nestedApplyPatch, nestedCommand, type ScriptCommand } from './scripts.js';
import { readSessionNames, type SessionNames } from './session-names.js';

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
  client: string | null;
  events: CodexEvent[];
  spawnedAgents: Map<string, { description: string; agentType: string; toolUseId: string }>;
  nestedMcpCalls: Map<string, string[]>;
  /** The raw scripts whose commands are calls of their own. */
  commandScripts: Set<string>;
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
    const names = new Set<string>();
    for (const entry of listDir(dir, report)) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      const name = entry.isFile() ? rolloutName(entry.name) : null;
      if (name) names.add(name);
    }
    for (const name of names) {
      const path = join(dir, name);
      const st = statRollout(path, report);
      if (st) out.files.push({ path, ...st });
    }
  };
  const archiveDir = archiveDirOf(rootPath);
  const archived = new Set<string>();
  const listArchive = (): void => {
    if (archiveDir === resolve(rootPath)) return;
    const entries = listDir(archiveDir, (path) => {
      report(path);
      // Any session that is missing now may be in there.
      report(rootPath);
    });
    for (const entry of entries) {
      const name = entry.isFile() ? rolloutName(entry.name) : null;
      const path = name && unarchivedPath(rootPath, name);
      if (path) archived.add(path);
    }
  };
  // On both sides of the walk, or a session that is archived or brought back meanwhile is in neither list.
  listArchive();
  walk(rootPath);
  listArchive();
  for (const { path } of out.files) archived.delete(path);
  for (const path of archived) {
    const st = statRollout(path, report);
    if (st) out.files.push({ path, ...st });
  }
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

interface CodexContext {
  parents: Map<string, string>;
  paths: Map<string, string>;
  /** Threads that are known to have no parent, whether their rollout can be read or not. */
  roots: Set<string>;
  unread: Set<string>;
  /** Whether a rollout that is not in `paths` may still be there. */
  incomplete: boolean;
}

// A rollout can become readable without a change of time or size, which the fingerprint would miss.
const ctxCache = new Map<string, { fp: string; ctx: CodexContext; unreadPaths: string[] }>();

function fingerprint({ files, unreadable }: RolloutList): string {
  return [...files.map((f) => `${f.path}:${f.mtimeMs}:${f.size}`), ...unreadable].sort().join('|');
}

export function getCodexContext(filePath: string): CodexContext {
  const root = rootOf(filePath);
  const rollouts = lastRollouts.get(root) ?? walkRollouts(root);
  const fp = fingerprint(rollouts);
  const cached = ctxCache.get(root);
  if (cached && cached.fp === fp && cached.unreadPaths.every((p) => firstLine(p) === null)) return cached.ctx;
  const parents = new Map<string, string>();
  const paths = new Map<string, string>();
  const roots = new Set<string>();
  const unread = new Set<string>();
  const unreadPaths: string[] = [];
  for (const f of rollouts.files) {
    const line = firstLine(f.path);
    if (line === null) {
      const threadId = sessionIdFromPath(f.path);
      const sessionId = cache.lastPrepared(f.path)?.sessionId;
      unread.add(threadId);
      if (sessionId) roots.add(sessionId);
      if (sessionId && sessionId !== threadId) parents.set(threadId, sessionId);
      unreadPaths.push(f.path);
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
  ctxCache.set(root, { fp, ctx, unreadPaths });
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
    raw = readRollout(parentPath);
  } catch (err) {
    // A damaged parent may be repaired, and a cost without its model would stay wrong for good.
    if (compressedRollout(parentPath)) throw err;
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
    raw = readRollout(path);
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
    if (command) return bashToolUse(command, id);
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

interface Call {
  block: ToolUseBlock;
  turnId: string;
  /** The turn with the call, and the one with its output once there is one. */
  callTurn: ContentBlock[];
  outputTurn?: ContentBlock[];
  script: string;
  /** The patch, when applying it is the only thing that the script does. */
  patch: PatchFile[];
  /** Whether the output says that the script did its work. */
  succeeded: boolean;
  /** The command, when running it is the only thing that the script does. */
  own: ScriptCommand | null;
  /** What Codex recorded about the command of the call. */
  run?: RecordedCommand;
  result?: ToolResultBlock;
  /** Whether it is known how the command ended. */
  exited?: boolean;
  copied: boolean;
  /** What the script did beside that, in the order of the records. */
  recorded: (PatchFile | RecordedCommand)[];
}

const recordedUse = (done: PatchFile | RecordedCommand, id: string): ToolUseBlock =>
  'command' in done ? bashToolUse(done.command, id) : patchFileToolUse(done, id);

const recordedOutcome = (done: PatchFile | RecordedCommand, id: string): ToolResultBlock => ({
  type: 'tool_result',
  tool_use_id: id,
  ...('command' in done ? recordedResult(done) : { content: patchFileStatus(done) }),
});

const patchToolUses = (files: PatchFile[], callId: string): ToolUseBlock[] =>
  files.map((f, i) => patchFileToolUse(f, files.length === 1 ? callId : `${callId}#${i}`));

const patchResults = (files: PatchFile[], uses: ToolUseBlock[]): ContentBlock[] =>
  files.map((f, i) => ({ type: 'tool_result', tool_use_id: uses[i]!.id, content: patchFileStatus(f) }));

export function parseRollout(path: string): CodexSession | null {
  let raw: string;
  try {
    raw = readRollout(path);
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
  let turnCwd = cwd;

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
  }>();
  const calls: Call[] = [];
  const callById = new Map<string, Call>();
  const directPatches = new Set<string>();
  /** The `exec` calls whose script has not ended, in the order of their start. */
  const scripts: Call[] = [];
  const scriptByCell = new Map<string, Call>();
  const callByProcess = new Map<string, Call>();
  const cellByWait = new Map<string, string>();
  const nestedMcpCalls = new Map<string, string[]>();
  const commandScripts = new Set<string>();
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

  const addCall = (block: ToolUseBlock, more: Partial<Call> = {}): Call => {
    const call: Call = {
      block, turnId, callTurn: blocks, script: '', patch: [], succeeded: false, own: null, copied: copying, recorded: [],
      ...more,
    };
    calls.push(call);
    callById.set(block.id, call);
    return call;
  };
  // A new turn starts only after the calls of the last one ended, with or without an output.
  const isCut = (call: Call): boolean => !call.outputTurn && call.turnId !== turnId;
  const endScript = (call: Call | undefined): void => {
    const at = call ? scripts.indexOf(call) : -1;
    if (at >= 0) scripts.splice(at, 1);
  };
  // The script that caused a completed item. The item has an id of its own, so only what runs at
  // that moment tells. The item of a direct call has the id of the call instead.
  const scriptOf = (...caused: ((call: Call) => boolean)[]): Call | undefined => {
    const running = scripts.filter((call) => !isCut(call));
    for (const test of caused) {
      const call = running.findLast(test);
      if (call) return call;
    }
    return running.at(-1);
  };
  const noteProcesses = (call: Call, output: string): void => {
    for (const id of runningProcesses(output)) if (!callByProcess.has(id)) callByProcess.set(id, call);
  };
  // A command can end long after its script, so the script that runs then may be another one.
  const callOfCommand = (run: RecordedCommand, started: Call | undefined): Call | undefined => {
    if (started && (!started.own || started.own.command === run.command)) return started;
    const waits = (call: Call): boolean =>
      call.copied === copying &&
      (call.own
        ? call.own.command === run.command && !call.run
        : namesCommand(call.script, run.command) &&
          !call.recorded.some((done) => 'command' in done && done.command === run.command));
    const running = scripts.filter((call) => !isCut(call));
    const others = running.filter((call) => !call.own && call.patch.length === 0);
    return (
      running.findLast(waits) ??
      others.findLast((call) => namesCommand(call.script, run.command)) ??
      calls.findLast((call) => call.script !== '' && waits(call) && (call.exited || !call.result?.is_error)) ??
      others.findLast((call) => /\b(?:exec_command|eval)\b/.test(call.script)) ??
      others.at(-1)
    );
  };
  const endCommand = (call: Call, script: RegExpMatchArray | null): void => {
    const { own, run, result } = call;
    if (!own || !result) return;
    const printed = script?.[1] === 'completed' ? script[2]! : null;
    const ended = printed !== null && own.printsResult ? printedResult(printed) : null;
    const exitCode = run?.exitCode ?? ended?.exitCode ?? null;
    if (run && (run.declined || (!script && !result.is_error))) Object.assign(result, recordedResult(run));
    else if (script) result.content = commandResultText(ended?.output ?? printed ?? str(result.content), exitCode);
    if (run?.failed || (exitCode !== null && exitCode !== 0)) result.is_error = true;
    call.exited ||= ended !== null;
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
      turnCwd = str(pl.cwd) || turnCwd;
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
      if (directPatches.has(str(item.id))) continue;
      const direct = callById.get(str(item.id));
      if (item.type === 'McpToolCall' && !direct && str(item.server) && str(item.tool)) {
        const name = mcpToolName(str(item.server), str(item.tool));
        const execId = scriptOf((call) => call.script.includes(name))?.block.id;
        if (execId) nestedMcpCalls.set(execId, [...(nestedMcpCalls.get(execId) ?? []), name]);
      } else if (item.type === 'FileChange') {
        const files = recordedFileChanges(item);
        const call =
          direct ??
          scriptOf(
            (c) => c.patch.length > 0 && c.recorded.length === 0 && isRecordOf(files, c.patch, turnCwd),
            (c) => c.patch.length === 0 && c.script.includes('apply_patch'),
          );
        if (item.status === 'completed') call?.recorded.push(...files);
        else if (call) call.patch = [];
      } else if (item.type === 'CommandExecution') {
        const run = recordedCommand(item);
        if (!run) continue;
        const started = callByProcess.get(run.processId);
        callByProcess.delete(run.processId);
        const call = direct ?? callOfCommand(run, started);
        if (!call) continue;
        if (!direct && call.own?.command !== run.command) {
          call.recorded.push(run);
          if (!call.own) commandScripts.add(call.block.id);
          continue;
        }
        call.run = run;
        // The command ended after its call, so the output of the call is only the start.
        if (call.result && !call.result.is_error && !call.exited) Object.assign(call.result, recordedResult(run));
        call.exited = true;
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
      addCall(block);
    } else if (kind === 'function_call_output') {
      open('user', ts);
      const callId = str(pl.call_id);
      const output = toolOutputText(pl.output);
      const waitedCell = cellByWait.get(callId);
      const waited = waitedCell !== undefined && !YIELD_RE.test(output) ? scriptByCell.get(waitedCell) : undefined;
      endScript(waited);
      // Without a record, only this output can tell the exit code.
      if (waited?.own?.printsResult && !waited.exited) endCommand(waited, output.match(SCRIPT_ENVELOPE_RE));
      const call = callById.get(callId);
      if (call) call.outputTurn = blocks;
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
      const isError =
        pl.is_error === true ||
        (exitCode !== null && exitCode !== 0) ||
        call?.run?.failed === true ||
        isCodexRefusalOutput(output);
      const result: ToolResultBlock = {
        type: 'tool_result',
        tool_use_id: callId,
        content: stripExecEnvelope(output),
        ...(isError ? { is_error: true } : {}),
      };
      blocks.push(result);
      if (call) {
        call.result = result;
        call.exited ||= exitCode !== null;
        if (call.block.name === 'Bash') noteProcesses(call, output);
      }
    } else if (kind === 'custom_tool_call') {
      open('assistant', ts);
      const name = str(pl.name);
      const callId = str(pl.call_id);
      const raw = str(pl.input);
      const patchFiles = name === 'apply_patch' ? patchedFiles(raw, turnCwd) : [];
      if (patchFiles.length > 0) {
        const fanned = patchToolUses(patchFiles, callId);
        for (const b of fanned) blocks.push(b);
        patchFanout.set(callId, {
          blocks: fanned,
          statuses: patchFiles.map(patchFileStatus),
          passthroughName: name,
          passthroughInput: { input: raw },
        });
        // Its edits are in the turn already, so a record of it adds none.
        directPatches.add(callId);
      } else {
        const own = name === 'exec' ? nestedCommand(raw) : null;
        const block: ToolUseBlock = own
          ? bashToolUse(own.command, callId)
          : { type: 'tool_use', id: callId, name, input: { input: raw } };
        blocks.push(block);
        const patch = name === 'exec' ? patchedFiles(nestedApplyPatch(raw) ?? '', turnCwd) : [];
        const call = addCall(block, { script: raw, patch, own });
        if (name === 'exec') scripts.push(call);
      }
    } else if (kind === 'custom_tool_call_output') {
      open('user', ts);
      const callId = str(pl.call_id);
      const output = toolOutputText(pl.output);
      const call = callById.get(callId);
      if (call) call.outputTurn = blocks;
      const cell = output.match(YIELD_RE)?.[1];
      if (call && cell) scriptByCell.set(cell, call);
      else endScript(call);
      const fan = patchFanout.get(callId);
      const exit = output.match(CUSTOM_ENVELOPE_RE);
      const script = output.match(SCRIPT_ENVELOPE_RE);
      const isError =
        pl.is_error === true ||
        (exit !== null && Number(exit[1]) !== 0) ||
        script?.[1] === 'failed' ||
        isCodexRefusalOutput(output);
      if (call && isError) call.patch = [];
      else if (call) call.succeeded = pl.is_error === false || script?.[1] === 'completed';
      if (fan && isError) {
        // Rejected patches must stay out of Files changed.
        for (const b of fan.blocks) {
          b.name = fan.passthroughName;
          b.input = fan.passthroughInput;
          blocks.push({ type: 'tool_result', tool_use_id: b.id, content: output, is_error: true });
        }
      } else if (fan && fan.blocks.length > 1) {
        fan.blocks.forEach((b, i) =>
          blocks.push({ type: 'tool_result', tool_use_id: b.id, content: fan.statuses[i]! }),
        );
      } else {
        const result: ToolResultBlock = {
          type: 'tool_result',
          tool_use_id: callId,
          content: stripCustomEnvelope(output),
          ...(isError ? { is_error: true } : {}),
        };
        blocks.push(result);
        if (call) {
          call.result = result;
          endCommand(call, script);
          if (call.own || !call.script.includes('write_stdin')) noteProcesses(call, output);
        }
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
  for (const call of calls) {
    const { block, callTurn, outputTurn, patch, recorded } = call;
    if (!outputTurn && !isCut(call)) continue;
    if (!call.succeeded && recorded.length === 0) continue;
    // The edits of a script that only applies one patch come from the patch and replace the call. A
    // fork may copy the call without its record, and the copy must give the same ids and paths.
    const alone = patch.length > 0;
    if (!alone && recorded.length === 0) continue;
    const uses = alone
      ? patchToolUses(patch, block.id)
      : recorded.map((done, i) => recordedUse(done, `${block.id}#${i}`));
    const place = (turn: ContentBlock[], at: number, added: ContentBlock[]): void => {
      turn.splice(alone ? at : at + 1, alone ? 1 : 0, ...added);
    };
    place(callTurn, callTurn.indexOf(block), uses);
    if (!outputTurn) continue;
    const resultAt = outputTurn.findIndex((b) => b.type === 'tool_result' && b.tool_use_id === block.id);
    place(outputTurn, resultAt, alone ? patchResults(patch, uses) : recorded.map((done, i) => recordedOutcome(done, uses[i]!.id)));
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
    client: codexClient(str(meta.originator)),
    events,
    spawnedAgents,
    nestedMcpCalls,
    commandScripts,
    forkedFrom: str(meta.forked_from_id) || null,
    copiedUuids,
    usageIds,
  };
}

/** While the names cannot be read, a session keeps the one that it was indexed with. */
function storedName(path: string, names: SessionNames): string {
  return (names ? names.get(sessionIdFromPath(path)) : cache.lastPrepared(path)?.title) ?? '';
}

export function nameMark(path: string, names: SessionNames): { bytes: number; ms: number } {
  const name = storedName(path, names);
  return name ? changeMark(name) : { bytes: 0, ms: 0 };
}

// What Codex puts before the prompt can be in the same text.
const PREAMBLE_END = /<\/(?:INSTRUCTIONS|environment_context)>/;

const oneLine = (text: string): string => text.trim().replace(/\s+/g, ' ');

/** Until Codex has made a name, it stores the start of the first message as one. */
function isStartOfPrompt(name: string, events: CodexEvent[]): boolean {
  const start = oneLine(name);
  for (const e of events) {
    if (e.type === 'assistant') return false;
    if (e.type !== 'user' || !Array.isArray(e.message.content)) continue;
    const parts = e.message.content.flatMap((b) => (b.type === 'text' ? b.text.split(PREAMBLE_END) : []));
    if (parts.some((part) => oneLine(part).startsWith(start))) return true;
  }
  return false;
}

function storedTitle(session: CodexSession, path: string): string {
  // A subagent's rows belong to the session of its parent, which has the title.
  const name = session.isSidechain ? '' : storedName(path, readSessionNames(rootOf(path)));
  return name && !isStartOfPrompt(name, session.events) ? name : '';
}

export function toCanonicalRows(session: CodexSession, filePath: string): CanonicalRow[] {
  const identity = {
    file_path: filePath,
    session_id: session.indexSessionId,
    cwd: session.cwd,
    is_sidechain: session.isSidechain,
  };
  const title = storedTitle(session, filePath);
  return session.events.map((e) => {
    if (e.type === 'system') return { ...compactionRow(e, identity), title };
    const { content, usage } = e.message;
    const blocks = Array.isArray(content) ? content : [];
    const row = messageRow(e, {
      ...identity,
      git_branch: session.gitBranch ?? null,
      provider: e.type === 'assistant' ? (session.modelProvider ?? null) : null,
      entrypoint: session.client,
      cache_write_tokens: 0,
      speed: usage?.speed === 'fast' ? 'fast' : null,
      nested_tool_names: nestedToolNamesCsv(blocks, (b) =>
        b.type === 'tool_use' ? session.nestedMcpCalls.get(b.id) : undefined,
      ),
      // The commands of a script name the skill files that it reads.
      skill_names: skillNamesCsv(blocks.filter((b) => b.type !== 'tool_use' || !session.commandScripts.has(b.id))),
      message_id: session.usageIds.get(usage) ?? null,
      forked_from_session_id: session.copiedUuids.has(e.uuid) ? session.forkedFrom : null,
    });
    return { ...row, title };
  });
}
