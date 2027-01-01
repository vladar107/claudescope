import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type {
  AssistantEvent,
  ContentBlock,
  MessageUsage,
  SystemEvent,
  ToolUseBlock,
  UserEvent,
} from '@claudescope/shared';
import { IMAGE_MIME, resolveImageWithin } from '../safe-image.js';
import { compactionRow, messageRow, type CanonicalRow } from '../canonical.js';
import { num, rec, str } from '../json.js';
import { subagentLabel } from '../subagent-label.js';
import { mcpToolInput, mcpToolName } from '../tool-names.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { isAbsent, isAccessible, listDir, statSource } from '../source-files.js';
import type { ReportUnreadable } from '../types.js';
import { readSummaries, type Summaries } from './summaries.js';

const firstStr = (...vals: unknown[]): string => {
  for (const v of vals) {
    const s = str(v);
    if (s) return s;
  }
  return '';
};

export const ANTIGRAVITY_UNKNOWN_CWD = '(unknown — Antigravity)';

const COMPACTION_PREFIX = '# Resuming from a compaction';

export interface AntigravityRecord {
  step_index?: number;
  source?: string;
  type?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: { name?: string; args?: Record<string, unknown> }[];
  status?: string;
  error?: unknown;
  exit_code?: unknown;
  media?: { mime_type?: string; uri?: string }[];
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
}

const zeroUsage = (): MessageUsage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

const tokens = (v: unknown): number => Math.max(0, num(v));

function responseUsage(r: AntigravityRecord): MessageUsage {
  return {
    input_tokens: tokens(r.input_tokens),
    output_tokens: tokens(r.output_tokens),
    cache_read_input_tokens: tokens(r.cache_read_tokens),
    cache_creation_input_tokens: 0,
  };
}

const hasUsage = (u: MessageUsage): boolean =>
  u.input_tokens + u.output_tokens + (u.cache_read_input_tokens ?? 0) > 0;

const isStep = (v: unknown): v is number => Number.isInteger(v);

function toolCalls(r: { tool_calls?: unknown }): Record<string, unknown>[] {
  return Array.isArray(r.tool_calls) ? r.tool_calls.map((c) => rec(c)) : [];
}

function convIdFromPath(filePath: string): string {
  return basename(dirname(dirname(dirname(filePath))));
}
export function appDataDirFromPath(filePath: string): string {
  return dirname(dirname(dirname(dirname(dirname(filePath)))));
}
export function convDirFromPath(filePath: string): string {
  return dirname(dirname(dirname(filePath)));
}

export interface AntigravityTranscript {
  convId: string;
  path: string;
  mtimeMs: number;
  size: number;
}

export function listTranscripts(appDataDir: string, unreadable?: ReportUnreadable): AntigravityTranscript[] {
  const brain = join(appDataDir, 'brain');
  const out: AntigravityTranscript[] = [];
  for (const e of listDir(brain, unreadable)) {
    if (!e.isDirectory()) continue;
    const path = join(brain, e.name, '.system_generated', 'logs', 'transcript_full.jsonl');
    const st = statSource(path, unreadable);
    if (st) out.push({ convId: e.name, path, ...st });
  }
  return out;
}

function readRecords(path: string): AntigravityRecord[] | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const out: AntigravityRecord[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v: unknown = JSON.parse(t);
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) out.push(v as AntigravityRecord);
    } catch {}
  }
  return out;
}

interface SubagentLink {
  parentConvId: string;
  prompt: string;
  typeName: string;
  toolUseId?: string;
}

interface AntigravityContext {
  history: Map<string, string>;
  /** False when the history could not be read, so that it may miss the folder of a conversation. */
  historyRead: boolean;
  subagents: Map<string, SubagentLink>;
  summaries: Summaries;
}

const SENDER_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const BARE_SENDER_RE = /sender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\s|$)/i;
const CONV_ID_RE =
  /Conversation ID[:=]?\s*`?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`?/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPAWN_RESULT_PREFIX = 'Created the following subagent';

function spawnedConvId(content: string): string | null {
  const at = content.slice(0, 512).indexOf(SPAWN_RESULT_PREFIX);
  if (at < 0) return null;
  const header = content.slice(0, at).split('\n');
  const lastLine = header.pop() ?? '';
  if (lastLine.trim() || !header.every((l) => !l.trim() || /^\s*[A-Za-z ]+ At:/.test(l))) return null;
  const nl = content.indexOf('\n', at);
  const body = nl < 0 ? '' : content.slice(nl + 1);
  let id = '';
  const open = body.indexOf('{');
  const close = body.lastIndexOf('}');
  if (open >= 0 && close > open) {
    try {
      id = str(rec(JSON.parse(body.slice(open, close + 1))).conversationId);
    } catch {}
  }
  if (!id) id = /"conversationId"\s*:\s*"([^"]*)"/.exec(body)?.[1] ?? '';
  return UUID_RE.test(id) ? id : null;
}

const historyPath = (appDataDir: string): string => join(appDataDir, 'history.jsonl');

/** Null when it is there but could not be read. */
function readHistory(appDataDir: string): Map<string, string> | null {
  const map = new Map<string, string>();
  let raw: string;
  try {
    raw = readFileSync(historyPath(appDataDir), 'utf8');
  } catch (err) {
    return isAbsent(err) ? map : null;
  }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const r = JSON.parse(t) as { conversationId?: unknown; workspace?: unknown };
      const cid = str(r.conversationId);
      const ws = str(r.workspace);
      if (cid && ws) map.set(cid, ws);
    } catch {}
  }
  return map;
}

interface ConvScan {
  convId: string;
  path: string;
  spawns: SubagentSpawn[];
  zipRecords?: AntigravityRecord[];
  step0?: { parentConvId: string; prompt: string };
}

const cache = ndjsonCache('antigravity');

/** `previous` keeps the links of a transcript that cannot be read now, so that its runs stay in their session. */
function buildSubagentMap(
  transcripts: Pick<AntigravityTranscript, 'convId' | 'path'>[],
  previous: Map<string, SubagentLink>,
): { subagents: Map<string, SubagentLink>; denied: string[] } {
  const map = new Map<string, SubagentLink>();
  const link = (childId: string, l: SubagentLink): boolean => {
    if (childId === l.parentConvId || map.has(childId)) return false;
    map.set(childId, l);
    return true;
  };
  const claimed = new Set<string>();

  const scans: ConvScan[] = [];
  const unread = new Set<string>();
  const denied: string[] = [];
  for (const t of transcripts) {
    const read = readRecords(t.path);
    if (!read) {
      unread.add(t.convId);
      if (!isAccessible(t.path)) denied.push(t.path);
    }
    const records = read ?? [];
    const ids = toolCallIds(t.convId, records);
    const ordered = orderRecords(records);
    const { results } = pairGenericResults(ordered, ids);
    let cliShaped = records.some((r) => str(r.type) === 'GENERIC' && spawnedConvId(str(r.content)));
    const scan: ConvScan = { convId: t.convId, path: t.path, spawns: [] };
    for (const { r, pos } of ordered) {
      toolCalls(r).forEach((call, ci) => {
        const callId = ids[pos]?.[ci];
        if (!callId || str(call.name) !== 'invoke_subagent') return;
        const { legacy, spawns } = subagentSpawns(rec(call.args), callId);
        if (!legacy) cliShaped = true;
        scan.spawns.push(...spawns);
        const childId = spawnedConvId(results.get(callId)?.content ?? '');
        const spawn = spawns.length === 1 ? spawns[0] : undefined;
        if (childId && spawn) {
          const linked = link(childId, {
            parentConvId: t.convId,
            prompt: spawn.prompt,
            typeName: spawn.typeName,
            toolUseId: spawn.taskId,
          });
          if (linked) claimed.add(spawn.taskId);
        }
      });
    }
    if (!cliShaped && scan.spawns.length > 0) scan.zipRecords = records;
    const first = records.find((r) => r.step_index === 0);
    if (first && str(first.type) === 'SYSTEM_MESSAGE') {
      const content = str(first.content);
      const parentConvId = content.match(BARE_SENDER_RE)?.[0].slice('sender='.length);
      if (parentConvId) scan.step0 = { parentConvId, prompt: extractSystemMessage(content) };
    }
    scans.push(scan);
  }

  for (const t of scans) {
    if (!t.zipRecords) continue;
    const pendingPrompts: SubagentSpawn[] = [];
    const seen = new Set<string>();
    for (const r of t.zipRecords) {
      for (const call of toolCalls(r)) {
        if (str(call.name) !== 'invoke_subagent') continue;
        pendingPrompts.push(...subagentSpawns(rec(call.args), '').spawns);
      }
      const content = str(r.content);
      const childId =
        r.type === 'SYSTEM_MESSAGE'
          ? content.match(SENDER_RE)?.[1]
          : r.type === 'PLANNER_RESPONSE'
            ? content.match(CONV_ID_RE)?.[1]
            : undefined;
      if (!childId || childId === t.convId || seen.has(childId)) continue;
      seen.add(childId);
      const spawn = pendingPrompts.shift();
      if (spawn) link(childId, { parentConvId: t.convId, prompt: spawn.prompt, typeName: spawn.typeName });
    }
  }

  for (const [childId, l] of previous) {
    if (!unread.has(childId) && !unread.has(l.parentConvId)) continue;
    if (link(childId, l) && l.toolUseId) claimed.add(l.toolUseId);
  }

  const byConv = new Map(scans.map((t) => [t.convId, t]));
  for (const t of scans) {
    if (!t.step0 || map.has(t.convId)) continue;
    const { parentConvId, prompt } = t.step0;
    const parent = byConv.get(parentConvId);
    if (!parent) continue;
    const spawn = parent.spawns.find((s) => !claimed.has(s.taskId) && s.prompt.trim() === prompt);
    const linked = link(
      t.convId,
      spawn
        ? { parentConvId, prompt: spawn.prompt, typeName: spawn.typeName, toolUseId: spawn.taskId }
        : { parentConvId, prompt, typeName: '' },
    );
    if (linked && spawn) claimed.add(spawn.taskId);
  }

  // After a restart there is no `previous`, but a run still has the session that it was last indexed in.
  if (unread.size > 0) {
    for (const t of scans) {
      if (map.has(t.convId)) continue;
      const root = cache.lastPrepared(t.path)?.sessionId;
      if (root && byConv.has(root)) link(t.convId, { parentConvId: root, prompt: '', typeName: '' });
    }
  }
  return { subagents: map, denied };
}

function rootConvId(convId: string, subagents: Map<string, SubagentLink>): string {
  return ancestorConvIds(convId, subagents).at(-1) ?? convId;
}

export function ancestorConvIds(convId: string, subagents: Map<string, SubagentLink>): string[] {
  const out: string[] = [];
  let cur = convId;
  const guard = new Set<string>();
  while (subagents.has(cur) && !guard.has(cur)) {
    guard.add(cur);
    cur = subagents.get(cur)!.parentConvId;
    out.push(cur);
  }
  return out;
}

// Access can come back without a change of time or size, which the fingerprint would miss.
const ctxCache = new Map<string, { fp: string; ctx: Omit<AntigravityContext, 'summaries'>; denied: string[] }>();

function fingerprint(appDataDir: string, transcripts: AntigravityTranscript[], unreadable: string[]): string {
  let hist = 0;
  try {
    hist = Math.floor(statSync(historyPath(appDataDir)).mtimeMs);
  } catch {}
  const ts = [...transcripts.map((t) => `${t.convId}:${t.mtimeMs}:${t.size}`), ...unreadable].sort().join('|');
  return `${hist}|${ts}`;
}

export function getContext(appDataDir: string): AntigravityContext {
  const unreadable: string[] = [];
  const transcripts = listTranscripts(appDataDir, (path) => unreadable.push(path));
  const summaries = readSummaries(appDataDir);
  const fp = fingerprint(appDataDir, transcripts, unreadable);
  const cached = ctxCache.get(appDataDir);
  if (cached && cached.fp === fp && !cached.denied.some(isAccessible)) return { ...cached.ctx, summaries };
  const { subagents, denied } = buildSubagentMap(
    [...transcripts, ...unreadable.map((path) => ({ convId: convIdFromPath(path), path }))],
    cached?.ctx.subagents ?? new Map(),
  );
  const history = readHistory(appDataDir);
  if (!history && !isAccessible(historyPath(appDataDir))) denied.push(historyPath(appDataDir));
  const ctx = {
    history: history ?? cached?.ctx.history ?? new Map(),
    historyRead: history !== null,
    subagents,
  };
  ctxCache.set(appDataDir, { fp, ctx, denied });
  return { ...ctx, summaries };
}

export function subagentMetaFor(path: string): {
  agentType: string;
  description: string;
  prompt: string;
  parentConvId: string;
  toolUseId?: string;
} | null {
  const link = getContext(appDataDirFromPath(path)).subagents.get(convIdFromPath(path));
  if (!link) return null;
  return {
    agentType: link.typeName,
    description: subagentLabel(link.prompt),
    prompt: link.prompt,
    parentConvId: link.parentConvId,
    ...(link.toolUseId ? { toolUseId: link.toolUseId } : {}),
  };
}

function cleanUserRequest(content: string): string {
  const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m?.[1] ?? content).trim();
}

function parseModel(content: string): string | null {
  const m = content.match(/Model Selection[\s\S]*?\bto\s+(.+?)\.\s/i);
  return m?.[1] ? m[1].trim() : null;
}

function extractSystemMessage(content: string): string {
  const idx = content.indexOf('content=');
  const body = idx >= 0 ? content.slice(idx + 'content='.length) : content;
  return body.replace(/<\/?SYSTEM_MESSAGE>/g, '').trim();
}

function extractFilePath(content: string): string {
  const m = content.match(/file:\/\/(\/[^\s`)]+)/);
  return m?.[1] ?? '';
}

function extractImagePaths(content: string): string[] {
  const out: string[] = [];
  const re = /^[ \t]*-[ \t]+(.+\.(?:png|jpe?g|gif|webp))[ \t]*\r?$/gim;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) if (m[1]) out.push(m[1].trim());
  return out;
}

function listedImagePaths(r: AntigravityRecord): string[] {
  const media = (Array.isArray(r.media) ? r.media : [])
    .map((m) => str(rec(m).uri).trim())
    .filter((uri) => IMAGE_MIME[extname(uri).toLowerCase()] !== undefined);
  return [...extractImagePaths(str(r.content)), ...media];
}

function imageCandidates(convId: string, listed: string): string[] {
  const posix = `/${listed.replace(/\\/g, '/')}`;
  const marker = `/brain/${convId}/`;
  const at = posix.lastIndexOf(marker);
  let rels: string[];
  if (at >= 0) {
    rels = [posix.slice(at + marker.length)];
  } else {
    const name = posix.slice(posix.lastIndexOf('/') + 1);
    rels = [`.user_uploaded/${name}`, name];
  }
  return rels.filter((rel) => rel.split('/').every((seg) => seg !== '' && seg !== '..'));
}

function userImageBlocks(convDir: string, convId: string, r: AntigravityRecord): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const inlined = new Set<string>();
  for (const listed of listedImagePaths(r)) {
    for (const rel of imageCandidates(convId, listed)) {
      const path = join(convDir, rel);
      if (inlined.has(path)) break;
      const img = resolveImageWithin(convDir, path);
      if (img) {
        inlined.add(path);
        blocks.push(img);
        break;
      }
    }
  }
  return blocks;
}

export function uploadedImagePaths(filePath: string): string[] {
  const convId = convIdFromPath(filePath);
  const convDir = convDirFromPath(filePath);
  const out = new Set<string>();
  for (const r of readRecords(filePath) ?? []) {
    if (str(r.type) !== 'USER_INPUT') continue;
    for (const listed of listedImagePaths(r)) {
      for (const rel of imageCandidates(convId, listed)) out.add(join(convDir, rel));
    }
  }
  return [...out];
}

type ToolKind = 'read' | 'write' | 'list';

function toolKind(name: string): ToolKind | null {
  if (name === 'view_file') return 'read';
  if (name === 'write_to_file') return 'write';
  if (name === 'list_dir') return 'list';
  return null;
}

function resultKind(type: string): ToolKind | null {
  if (type === 'VIEW_FILE') return 'read';
  if (type === 'CODE_ACTION') return 'write';
  if (type === 'LIST_DIRECTORY') return 'list';
  return null;
}

interface SubagentSpawn {
  prompt: string;
  typeName: string;
  taskId: string;
}

function subagentSpawns(
  args: Record<string, unknown>,
  callId: string,
): { legacy: boolean; spawns: SubagentSpawn[] } {
  const subs = args.Subagents;
  if (Array.isArray(subs)) {
    return {
      legacy: true,
      spawns: subs.map((s, k) => {
        const sr = rec(s);
        return { prompt: str(sr.Prompt), typeName: str(sr.TypeName), taskId: `${callId}-${k}` };
      }),
    };
  }
  return { legacy: false, spawns: [{ prompt: str(args.Prompt), typeName: str(args.TypeName), taskId: callId }] };
}

function toolUseBlocks(
  name: string,
  args: Record<string, unknown>,
  id: string,
  succeeded: boolean,
): ToolUseBlock[] {
  switch (name) {
    case 'read_file': {
      const start = args.StartLine;
      const end = args.EndLine;
      return [
        {
          type: 'tool_use',
          id,
          name: 'Read',
          input: {
            file_path: str(args.Path),
            ...(typeof start === 'number' ? { offset: start } : {}),
            ...(typeof start === 'number' && typeof end === 'number' ? { limit: end - start + 1 } : {}),
          },
        },
      ];
    }
    case 'write_file':
      if (!succeeded) break;
      return [{ type: 'tool_use', id, name: 'Write', input: { file_path: str(args.Path), content: str(args.Content) } }];
    case 'edit_file':
      if (!succeeded) break;
      if (Array.isArray(args.Edits)) {
        return [
          {
            type: 'tool_use',
            id,
            name: 'MultiEdit',
            input: {
              file_path: str(args.Path),
              edits: args.Edits.map((e) => ({ old_string: str(rec(e).Target), new_string: str(rec(e).Replacement) })),
            },
          },
        ];
      }
      return [
        {
          type: 'tool_use',
          id,
          name: 'Edit',
          input: { file_path: str(args.Path), old_string: str(args.Target), new_string: str(args.Replacement) },
        },
      ];
    case 'write_to_file':
      return [
        {
          type: 'tool_use',
          id,
          name: 'Write',
          input: { file_path: str(args.TargetFile), content: str(args.CodeContent) },
        },
      ];
    case 'view_file':
      return [
        {
          type: 'tool_use',
          id,
          name: 'Read',
          input: { file_path: firstStr(args.AbsolutePath, args.TargetFile, args.Path) },
        },
      ];
    case 'call_mcp_tool': {
      const { ServerName, ToolName, ...rest } = args;
      if (!str(ServerName) || !str(ToolName)) break;
      const mcpName = mcpToolName(str(ServerName), str(ToolName));
      return [{ type: 'tool_use', id, name: mcpName, input: mcpToolInput(rest, 'Arguments') }];
    }
    case 'invoke_subagent':
      return subagentSpawns(args, id).spawns.map(
        (s) =>
          ({
            type: 'tool_use',
            id: s.taskId,
            name: 'Task',
            input: { description: subagentLabel(s.prompt), subagent_type: s.typeName, prompt: s.prompt },
          }) as ToolUseBlock,
      );
    default:
      if (/^(run[_-]?(command|terminal)|terminal|shell|exec)/i.test(name)) {
        return [
          {
            type: 'tool_use',
            id,
            name: 'Bash',
            input: { command: firstStr(args.Command, args.CommandLine, args.command) },
          },
        ];
      }
  }
  return [{ type: 'tool_use', id, name, input: args }];
}

function synthToolUse(kind: ToolKind, content: string, id: string): ToolUseBlock {
  const name = kind === 'read' ? 'Read' : kind === 'write' ? 'Write' : 'list_dir';
  const path = extractFilePath(content);
  return { type: 'tool_use', id, name, input: name === 'list_dir' ? { path } : { file_path: path } };
}

export function toolCallIds(
  convId: string,
  records: readonly { step_index?: unknown; tool_calls?: unknown }[],
): string[][] {
  const stepCount = new Map<number, number>();
  for (const r of records) {
    if (isStep(r.step_index)) stepCount.set(r.step_index, (stepCount.get(r.step_index) ?? 0) + 1);
  }
  return records.map((r, pos) => {
    const step = r.step_index;
    const prefix = !isStep(step)
      ? `${convId}-p${pos}`
      : (stepCount.get(step) ?? 0) > 1
        ? `${convId}-s${step}.${pos}`
        : `${convId}-s${step}`;
    return toolCalls(r).map((_, ci) => `${prefix}-c${ci}`);
  });
}

export interface OrderedRecord {
  r: AntigravityRecord;
  pos: number;
}

export function orderRecords(records: readonly AntigravityRecord[]): OrderedRecord[] {
  const key = ({ r, pos }: OrderedRecord): number => (isStep(r.step_index) ? r.step_index : pos);
  return records.map((r, pos) => ({ r, pos })).sort((a, b) => key(a) - key(b));
}

// Anchored to the tool's own header, because the output after it can hold the same words.
const EXIT_LINE_RE =
  /^Created At: [^\n]*\nCompleted At: [^\n]*\n(?:The tool's output was truncated [^\n]*\n\nHere is a preview [^\n]*\n)?Command exited with code (-?\d+)\.(?:\n|$)/;

function commandExitCode(r: AntigravityRecord): number | null {
  if (typeof r.exit_code === 'number') return r.exit_code;
  const m = EXIT_LINE_RE.exec(str(r.content));
  return m ? Number(m[1]) : null;
}

export interface GenericResult {
  content: string;
  status: string;
  hasError: boolean;
  exitCode: number | null;
}

export interface GenericPairing {
  results: Map<string, GenericResult>;
  answerTo: Map<number, string>;
  typedResults: boolean;
  // One missing result makes every positional pairing in that response uncertain.
  partlyAnswered: Set<number>;
}

export function pairGenericResults(ordered: readonly OrderedRecord[], ids: string[][]): GenericPairing {
  const results = new Map<string, GenericResult>();
  const answerTo = new Map<number, string>();
  const typedResults = ordered.some(({ r }) => resultKind(str(r.type)) !== null);
  const positional = new Map<number, string[]>();
  let open: string[] = [];
  for (const { r, pos } of ordered) {
    const type = str(r.type);
    if (type === 'USER_INPUT') {
      open = [];
    } else if (type === 'PLANNER_RESPONSE') {
      open = toolCalls(r).flatMap((call, ci) => {
        const id = ids[pos]?.[ci];
        return id && !(typedResults && toolKind(str(call.name))) ? [id] : [];
      });
      if (open.length > 0) positional.set(pos, [...open]);
    } else if (type === 'GENERIC') {
      const id = open.shift();
      if (!id) continue;
      const hasError = r.error !== undefined && r.error !== null;
      const errorText = typeof r.error === 'string' ? r.error : JSON.stringify(r.error);
      results.set(id, {
        content: str(r.content) || (hasError ? errorText : ''),
        status: str(r.status),
        hasError,
        exitCode: commandExitCode(r),
      });
      answerTo.set(pos, id);
    }
  }
  const partlyAnswered = new Set<number>();
  for (const [pos, callIds] of positional) {
    if (callIds.some((id) => !results.has(id))) partlyAnswered.add(pos);
  }
  return { results, answerTo, typedResults, partlyAnswered };
}

/** While a file that names them cannot be read, a session keeps the folder and the title that it was indexed with. */
function sideFactsOf(filePath: string, ctx: AntigravityContext): { cwd: string; title: string } {
  const convId = convIdFromPath(filePath);
  const sessionId = rootConvId(convId, ctx.subagents);
  const { history, historyRead, summaries } = ctx;
  const summary = summaries.byConv.get(sessionId);
  const indexed = historyRead && summaries.read ? null : cache.lastPrepared(filePath);
  const indexedCwd = indexed?.cwd === ANTIGRAVITY_UNKNOWN_CWD ? '' : indexed?.cwd;
  const cwd = history.get(sessionId) || (!historyRead && indexedCwd) || summary?.cwd || indexedCwd;
  const title = summary?.title || (summaries.read ? '' : indexed?.title);
  // A subagent's rows belong to the session of its parent, which has the title.
  return { cwd: cwd || ANTIGRAVITY_UNKNOWN_CWD, title: (sessionId === convId && title) || '' };
}

/**
 * What discovery adds to the size and the time of a transcript, so that the indexer loads it again when its folder or
 * its title changes: these are not in the transcript. Both stay small, because users see the size and the time.
 */
export function sideFactsMark(filePath: string, ctx: AntigravityContext): { bytes: number; ms: number } {
  const { cwd, title } = sideFactsOf(filePath, ctx);
  if (cwd === ANTIGRAVITY_UNKNOWN_CWD && !title) return { bytes: 0, ms: 0 };
  const hash = createHash('sha256').update(JSON.stringify([cwd, title])).digest();
  return { bytes: 1 + (hash.readUInt32BE(0) % 1021), ms: hash.readUInt32BE(4) % 997 };
}

export interface AntigravitySession {
  sessionId: string;
  convId: string;
  cwd: string;
  title: string;
  isSidechain: boolean;
  model: string | null;
  events: (UserEvent | AssistantEvent | SystemEvent)[];
}

export function parseAntigravitySession(
  filePath: string,
  opts: { resolveImages?: boolean } = {},
): AntigravitySession | null {
  const raw = readRecords(filePath);
  if (!raw) return null;
  const convId = convIdFromPath(filePath);
  const convDir = convDirFromPath(filePath);
  const ctx = getContext(appDataDirFromPath(filePath));

  const isSidechain = ctx.subagents.has(convId);
  const sessionId = isSidechain ? rootConvId(convId, ctx.subagents) : convId;
  const { cwd, title } = sideFactsOf(filePath, ctx);
  const resolveImages = opts.resolveImages ?? false;

  const ids = toolCallIds(convId, raw);
  const records = orderRecords(raw);
  const generic = pairGenericResults(records, ids);

  const events: (UserEvent | AssistantEvent | SystemEvent)[] = [];
  let seq = 0;
  let orphanSeq = 0;
  let prevUuid: string | null = null;
  let model: string | null = null;
  let modelFromResponse = false;
  const nextUuid = (): string => `${convId}-${String(seq++).padStart(6, '0')}`;
  const nextOrphanId = (): string => `${convId}-orphan-${orphanSeq++}`;
  const envelope = (ts: string): Pick<
    UserEvent,
    'sessionId' | 'timestamp' | 'cwd' | 'isSidechain'
  > => ({ sessionId, timestamp: ts, cwd, isSidechain });

  const pending: Record<ToolKind, string[]> = { read: [], write: [], list: [] };
  const genericTarget = new Map<string, ToolUseBlock>();

  const emitUser = (ts: string, blocks: ContentBlock[]): void => {
    if (blocks.length === 0) return;
    const uuid = nextUuid();
    events.push({
      uuid,
      parentUuid: prevUuid,
      ...envelope(ts),
      type: 'user',
      message: { role: 'user', content: blocks },
    } as UserEvent);
    prevUuid = uuid;
  };
  const emitAssistant = (ts: string, blocks: ContentBlock[], usage: MessageUsage = zeroUsage()): void => {
    if (blocks.length === 0 && !hasUsage(usage)) return;
    const uuid = nextUuid();
    events.push({
      uuid,
      parentUuid: prevUuid,
      ...envelope(ts),
      type: 'assistant',
      message: {
        role: 'assistant',
        ...(model ? { model } : {}),
        content: blocks,
        usage,
      },
    } as AssistantEvent);
    prevUuid = uuid;
  };

  for (const { r, pos } of records) {
    const type = str(r.type);
    const ts = str(r.created_at);
    const content = str(r.content);
    if (type === 'CONVERSATION_HISTORY') continue;

    if (type === 'CHECKPOINT') {
      if (!content.trimStart().startsWith(COMPACTION_PREFIX)) continue;
      const summary = /<summary>([\s\S]*?)<\/summary>/.exec(content)?.[1]?.trim() || content.trim();
      const preTokens = tokens(r.input_tokens) + tokens(r.cache_read_tokens);
      events.push({
        uuid: nextUuid(),
        parentUuid: prevUuid,
        ...envelope(ts),
        type: 'system',
        subtype: 'compact_boundary',
        summary,
        ...(preTokens > 0 ? { compactMetadata: { preTokens } } : {}),
      } as SystemEvent);
      continue;
    }

    if (type === 'USER_INPUT') {
      pending.read.length = 0;
      pending.write.length = 0;
      pending.list.length = 0;
      const mm = parseModel(content);
      if (mm && !modelFromResponse) model = mm;
      const blocks: ContentBlock[] = [];
      const text = cleanUserRequest(content);
      if (text) blocks.push({ type: 'text', text });
      if (resolveImages) blocks.push(...userImageBlocks(convDir, convId, r));
      emitUser(ts, blocks);
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      if (str(r.model)) {
        model = str(r.model);
        modelFromResponse = true;
      }
      const blocks: ContentBlock[] = [];
      if (str(r.thinking)) blocks.push({ type: 'thinking', thinking: str(r.thinking) });
      if (content) blocks.push({ type: 'text', text: content });
      toolCalls(r).forEach((call, ci) => {
        const id = ids[pos]?.[ci];
        if (!id) return;
        const name = str(call.name);
        const result = generic.results.get(id);
        const succeeded =
          !generic.partlyAnswered.has(pos) && !!result && result.status === 'DONE' && !result.hasError;
        const tubs = toolUseBlocks(name, rec(call.args), id, succeeded);
        blocks.push(...tubs);
        const k = generic.typedResults ? toolKind(name) : null;
        if (k) pending[k].push(id);
        else if (tubs[0]) genericTarget.set(id, tubs[0]);
      });
      emitAssistant(ts, blocks, responseUsage(r));
      continue;
    }

    const rk = resultKind(type);
    if (rk) {
      const id = pending[rk].shift();
      if (id) {
        emitUser(ts, [{ type: 'tool_result', tool_use_id: id, content }]);
      } else if (rk === 'write') {
        emitAssistant(ts, [{ type: 'text', text: content }]);
      } else {
        const tid = nextOrphanId();
        emitAssistant(ts, [synthToolUse(rk, content, tid)]);
        emitUser(ts, [{ type: 'tool_result', tool_use_id: tid, content }]);
      }
      continue;
    }

    if (type === 'SYSTEM_MESSAGE') {
      const text = extractSystemMessage(content);
      if (!text) continue;
      const isPrompt = r.step_index === 0 && BARE_SENDER_RE.test(content);
      emitUser(ts, [
        { type: 'text', text: isPrompt ? text : `<task-notification>\n${text}\n</task-notification>` },
      ]);
      continue;
    }

    if (type === 'GENERIC') {
      const callId = generic.answerTo.get(pos);
      const target = callId ? genericTarget.get(callId) : undefined;
      const result = callId ? generic.results.get(callId) : undefined;
      if (target && result) {
        // Another tool's result can start with the same line, such as a command run by an MCP server.
        const exitCode = target.name === 'Bash' ? result.exitCode : null;
        const failed = result.status === 'ERROR' || result.hasError || (exitCode !== null && exitCode !== 0);
        emitUser(ts, [
          { type: 'tool_result', tool_use_id: target.id, content: result.content, ...(failed ? { is_error: true } : {}) },
        ]);
        continue;
      }
    }

    if (content) {
      if (str(r.source) === 'USER_EXPLICIT') emitUser(ts, [{ type: 'text', text: content }]);
      else emitAssistant(ts, [{ type: 'text', text: content }]);
    }
  }

  return { sessionId, convId, cwd, title, isSidechain, model, events };
}

export function toCanonicalRows(session: AntigravitySession, filePath: string): CanonicalRow[] {
  const identity = {
    file_path: filePath,
    session_id: session.sessionId,
    cwd: session.cwd,
    is_sidechain: session.isSidechain,
  };
  return session.events.map((e) => ({
    ...(e.type === 'system'
      ? compactionRow(e, identity, { preTokens: e.compactMetadata?.preTokens })
      : messageRow(e, identity)),
    title: session.title,
  }));
}
