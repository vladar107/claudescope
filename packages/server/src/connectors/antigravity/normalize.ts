/**
 * Google Antigravity session → canonical thread normalizer.
 *
 * Source layout: `<appDataDir>/brain/<conv-id>/.system_generated/logs/transcript_full.jsonl`
 * (the CLI's `~/.gemini/antigravity-cli/` and the desktop app's `~/.gemini/antigravity/`
 * share this shape). Each line is one step:
 * `{step_index, source, type, status, created_at, content, thinking?, tool_calls?}`.
 * Assistant prose lives in `content` (type `PLANNER_RESPONSE`), reasoning in a
 * PLAINTEXT `thinking` field (like pi — it renders in full), and tool *results*
 * arrive as SEPARATE later records — typed (`VIEW_FILE`/`LIST_DIRECTORY`/
 * `CODE_ACTION`, desktop) or `GENERIC` (CLI) — correlated to their call by record
 * type + order (there is no call/result id).
 *
 * Two quirks drive the design:
 *  - **cwd is out-of-band** — it isn't in the transcript; the sibling
 *    `<appDataDir>/history.jsonl` maps `conversationId → workspace`. Absent → the
 *    `(unknown — Antigravity)` bucket (mirrors Junie).
 *  - **subagents are separate conversations** — `invoke_subagent` spawns a fresh
 *    `brain/<sub-id>/…` transcript, linked to the parent only by text: the CLI's
 *    spawn result names the child (`Created the following subagent: {conversationId}`,
 *    giving the exact `Task` id), the desktop parent's `SYSTEM_MESSAGE sender=<sub-id>`
 *    / "Conversation ID:" prose names it in order, and the child's step-0
 *    `SYSTEM_MESSAGE sender=<parent-id>` names its parent. We build a child→parent
 *    map ({@link buildSubagentMap}) and RE-PARENT each subagent transcript under its
 *    root conversation (`is_sidechain=true`), so subagents don't surface as orphan
 *    sessions and `buildSubagentRuns` can anchor them to the parent's
 *    `invoke_subagent` call (mapped to a canonical `Task` tool_use).
 *
 * Usage is per response: each CLI `PLANNER_RESPONSE` is one model call and
 * carries its `model` id, `input_tokens`, `cache_read_tokens` (additive, not a
 * subset of input) and `output_tokens`, stamped on that response's row. Every
 * other row carries zero usage, and `message_id`/`forked_from` are NULL, so each
 * row counts once. Desktop transcripts without these fields index at zero. A
 * compaction CHECKPOINT's tokens feed only its divider's size, never the totals.
 *
 * STRICTLY READ-ONLY with respect to ~/.gemini — files are only ever read.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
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
import { toolNamesCsv } from '../tool-names.js';
import { skillNamesCsv } from '../skill-names.js';
import { toolErrorCount, toolErrorText } from '../tool-errors.js';
import { subagentNamesCsv } from '../subagent-names.js';
import { compactionRow, type CanonicalRow } from '../canonical.js';
import { num, rec, str } from '../json.js';

/** First non-empty string among the candidates (unlike `??`, skips `''`). */
const firstStr = (...vals: unknown[]): string => {
  for (const v of vals) {
    const s = str(v);
    if (s) return s;
  }
  return '';
};

/** Junie-style bucket for a session whose cwd can't be resolved. */
export const ANTIGRAVITY_UNKNOWN_CWD = '(unknown — Antigravity)';

/** A real compaction CHECKPOINT's content starts with this heading. */
const COMPACTION_PREFIX = '# Resuming from a compaction';

/** One `transcript_full.jsonl` step record (schema-loose; unknown fields tolerated). */
export interface AntigravityRecord {
  step_index?: number;
  source?: string; // USER_EXPLICIT | SYSTEM | MODEL
  type?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: { name?: string; args?: Record<string, unknown> }[];
  status?: string;
  error?: unknown;
  media?: { mime_type?: string; uri?: string }[];
  /** Model id on a CLI `PLANNER_RESPONSE`. */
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

/** A token count from the record: a non-number or negative value reads 0. */
const tokens = (v: unknown): number => Math.max(0, num(v));

/** One `PLANNER_RESPONSE`'s usage. Cache writes are not recorded. */
function responseUsage(r: AntigravityRecord): MessageUsage {
  return {
    input_tokens: tokens(r.input_tokens),
    output_tokens: tokens(r.output_tokens),
    cache_read_input_tokens: tokens(r.cache_read_tokens),
    cache_creation_input_tokens: 0,
  };
}

/** Any of the fields {@link responseUsage} fills is non-zero. */
const hasUsage = (u: MessageUsage): boolean =>
  u.input_tokens + u.output_tokens + (u.cache_read_input_tokens ?? 0) > 0;

/** A usable `step_index`: anything else (missing, a string, a float) orders and
 *  names the record by its file position instead. */
const isStep = (v: unknown): v is number => Number.isInteger(v);

/** A record's tool calls, each an object (a `null` or non-object entry reads as `{}`). */
function toolCalls(r: { tool_calls?: unknown }): Record<string, unknown>[] {
  return Array.isArray(r.tool_calls) ? r.tool_calls.map((c) => rec(c)) : [];
}

// --- path helpers -----------------------------------------------------------
// `<appDataDir>/brain/<conv-id>/.system_generated/logs/transcript_full.jsonl`

/** conv-id (the `brain/<conv-id>` dir name) from a transcript path. */
function convIdFromPath(filePath: string): string {
  return basename(dirname(dirname(dirname(filePath))));
}
/** The appDataDir (parent of `brain/`) from a transcript path. */
export function appDataDirFromPath(filePath: string): string {
  return dirname(dirname(dirname(dirname(dirname(filePath)))));
}
/** The conversation dir (holds `.user_uploaded/`, or legacy flat
 *  `uploaded_media_*.png`) from a transcript path. */
export function convDirFromPath(filePath: string): string {
  return dirname(dirname(dirname(filePath)));
}

/** A discovered transcript file under one appDataDir. */
export interface AntigravityTranscript {
  convId: string;
  path: string;
  mtimeMs: number;
  size: number;
}

/** Every `brain/<conv-id>/.system_generated/logs/transcript_full.jsonl` under `appDataDir`. */
export function listTranscripts(appDataDir: string): AntigravityTranscript[] {
  const brain = join(appDataDir, 'brain');
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(brain, { withFileTypes: true });
  } catch {
    return []; // no such appDataDir (surface not installed)
  }
  const out: AntigravityTranscript[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const path = join(brain, e.name, '.system_generated', 'logs', 'transcript_full.jsonl');
    try {
      const st = statSync(path);
      out.push({ convId: e.name, path, mtimeMs: Math.floor(st.mtimeMs), size: st.size });
    } catch {
      /* a conversation dir without a transcript yet; ignore */
    }
  }
  return out;
}

/** Parse a `transcript_full.jsonl` into step records, tolerating bad lines. */
function readRecords(path: string): AntigravityRecord[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const out: AntigravityRecord[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v: unknown = JSON.parse(t);
      // A `null` or array line would crash every reader of `r.<field>`.
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) out.push(v as AntigravityRecord);
    } catch {
      /* tolerate a corrupt/partial line */
    }
  }
  return out;
}

// --- per-appDataDir context (history + subagent linkage), memoized -----------

interface SubagentLink {
  parentConvId: string;
  prompt: string;
  typeName: string;
  /** The spawning `Task` block's id, when the spawn result named this child. */
  toolUseId?: string;
}

interface AntigravityContext {
  /** conversationId → workspace (cwd). */
  history: Map<string, string>;
  /** subagent conv-id → its spawn linkage. */
  subagents: Map<string, SubagentLink>;
}

const SENDER_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
/** A sender that is a conversation itself, not one of its tasks (`<conv>/task-N`). */
const BARE_SENDER_RE = /sender=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\s|$)/i;
const CONV_ID_RE =
  /Conversation ID[:=]?\s*`?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`?/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPAWN_RESULT_PREFIX = 'Created the following subagent';

/** The conversation a CLI spawn result names, or null when the content is not one.
 *  The result is `Created At:`/`Completed At:` header lines, the prefix line, then a
 *  JSON object (loosely spaced) carrying `conversationId`. */
function spawnedConvId(content: string): string | null {
  // The prefix follows two short header lines; a long tool output never gets split.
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
    } catch {
      /* fall back to the field regex */
    }
  }
  if (!id) id = /"conversationId"\s*:\s*"([^"]*)"/.exec(body)?.[1] ?? '';
  return UUID_RE.test(id) ? id : null;
}

/** Read `history.jsonl` → conversationId → workspace (last workspace wins). */
function readHistory(appDataDir: string): Map<string, string> {
  const map = new Map<string, string>();
  let raw: string;
  try {
    raw = readFileSync(join(appDataDir, 'history.jsonl'), 'utf8');
  } catch {
    return map;
  }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const r = JSON.parse(t) as { conversationId?: unknown; workspace?: unknown };
      const cid = str(r.conversationId);
      const ws = str(r.workspace);
      if (cid && ws) map.set(cid, ws);
    } catch {
      /* skip */
    }
  }
  return map;
}

/** What {@link buildSubagentMap} keeps of one conversation after its first pass. */
interface ConvScan {
  convId: string;
  /** Every `invoke_subagent` spawn, in spawn order. */
  spawns: SubagentSpawn[];
  /** Full records, kept only for a desktop-shaped conversation that spawns (rule 2). */
  zipRecords?: AntigravityRecord[];
  /** The step-0 `SYSTEM_MESSAGE` from a conversation: who sent the prompt, and the prompt. */
  step0?: { parentConvId: string; prompt: string };
}

/**
 * Scan every transcript under `appDataDir` for subagent spawns, returning a
 * child-conv-id → {parent, prompt, typeName, toolUseId?} map. Three sources, in
 * precedence order (a child linked by an earlier one is never relinked):
 *  1. a CLI spawn result — the `GENERIC` paired with an `invoke_subagent` call
 *     names the child, so the link carries the exact `Task` id;
 *  2. the desktop zip — in a conversation with only `Subagents[]` spawns and no
 *     spawn result, the ordered prompts zip against the ordered child ids it
 *     references (`SYSTEM_MESSAGE sender=`, "Conversation ID:" prose). CLI
 *     completion notices arrive in completion order, so never there;
 *  3. the child's own step-0 prompt, `SYSTEM_MESSAGE sender=<parent-id>`, when
 *     that parent's transcript is here too. The first spawn of the parent's not
 *     claimed by rule 1 or an earlier child whose prompt equals it exactly gives
 *     the `Task` id and type; with none, the link has no `Task` id and the
 *     assembler matches by description (an 80-char first line, too coarse to
 *     pick between spawns that share a heading).
 */
function buildSubagentMap(appDataDir: string): Map<string, SubagentLink> {
  const map = new Map<string, SubagentLink>();
  const link = (childId: string, l: SubagentLink): boolean => {
    if (childId === l.parentConvId || map.has(childId)) return false;
    map.set(childId, l);
    return true;
  };
  const claimed = new Set<string>();

  const scans: ConvScan[] = [];
  for (const t of listTranscripts(appDataDir)) {
    const records = readRecords(t.path);
    const ids = toolCallIds(t.convId, records);
    const ordered = orderRecords(records);
    const { results } = pairGenericResults(ordered, ids);
    let cliShaped = records.some((r) => str(r.type) === 'GENERIC' && spawnedConvId(str(r.content)));
    const scan: ConvScan = { convId: t.convId, spawns: [] };
    for (const { r, pos } of ordered) {
      toolCalls(r).forEach((call, ci) => {
        const callId = ids[pos]?.[ci];
        if (!callId || str(call.name) !== 'invoke_subagent') return;
        const { legacy, spawns } = subagentSpawns(rec(call.args), callId);
        if (!legacy) cliShaped = true;
        scan.spawns.push(...spawns);
        const childId = spawnedConvId(results.get(callId)?.content ?? '');
        // One result names one child, so a multi-entry legacy call can't say which.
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
    // Walk records in order, pairing each spawned subagent prompt with the next
    // child conv-id this conversation produces. Child ids come ONLY from a
    // SYSTEM_MESSAGE `sender=` (the child messaged this parent) or a
    // PLANNER_RESPONSE "Conversation ID: <id>" announcement — we deliberately do
    // NOT scan a SYSTEM_MESSAGE body with the id regex, since a relayed summary
    // may quote unrelated conversation ids and inflate the pairing.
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

  const byConv = new Map(scans.map((t) => [t.convId, t]));
  for (const t of scans) {
    if (!t.step0 || map.has(t.convId)) continue;
    const { parentConvId, prompt } = t.step0;
    // A sender with no transcript here would re-key the child under a session
    // that never loads, so it stays top-level.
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
  return map;
}

/** Follow the parent chain to the top-level (non-subagent) conversation. Ids are
 *  compared as raw on-disk conv-ids throughout (map keys AND parentConvId), so the
 *  walk stays consistent for multi-level nesting. */
export function rootConvId(convId: string, subagents: Map<string, SubagentLink>): string {
  return ancestorConvIds(convId, subagents).at(-1) ?? convId;
}

/** The conversations above `convId`, parent first, up to its root
 *  (cycle-guarded). Empty for a top-level conversation. */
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

const ctxCache = new Map<string, { fp: string; ctx: AntigravityContext }>();

/** Cheap fingerprint: history mtime + every transcript's (id, mtime, size). */
function fingerprint(appDataDir: string): string {
  let hist = 0;
  try {
    hist = Math.floor(statSync(join(appDataDir, 'history.jsonl')).mtimeMs);
  } catch {
    /* no history yet */
  }
  const ts = listTranscripts(appDataDir)
    .map((t) => `${t.convId}:${t.mtimeMs}:${t.size}`)
    .sort()
    .join('|');
  return `${hist}|${ts}`;
}

/**
 * The memoized history + subagent map for an appDataDir. Rebuilt only when a
 * transcript or `history.jsonl` changes (so per-file `prepare`/`loadSession`
 * calls in one reindex reuse a single scan).
 */
export function getContext(appDataDir: string): AntigravityContext {
  const fp = fingerprint(appDataDir);
  const cached = ctxCache.get(appDataDir);
  if (cached && cached.fp === fp) return cached.ctx;
  const ctx: AntigravityContext = {
    history: readHistory(appDataDir),
    subagents: buildSubagentMap(appDataDir),
  };
  ctxCache.set(appDataDir, { fp, ctx });
  return ctx;
}

/**
 * Subagent metadata for a transcript, if it's a child: its type, the description
 * derived from the spawning prompt (identically to the `Task` block the spawning
 * conversation emits), the full spawning prompt, the conversation that spawned
 * it — which is the root at depth 1 and another subagent deeper — and the
 * spawning `Task` id when the spawn result named this child.
 */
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

// --- content cleaning -------------------------------------------------------

/** Unwrap `<USER_REQUEST>…</USER_REQUEST>` to the user's actual prose. */
function cleanUserRequest(content: string): string {
  const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m?.[1] ?? content).trim();
}

/** Human-readable model from a `<USER_SETTINGS_CHANGE>` blob ("… to <Name>. …"). */
function parseModel(content: string): string | null {
  const m = content.match(/Model Selection[\s\S]*?\bto\s+(.+?)\.\s/i);
  return m?.[1] ? m[1].trim() : null;
}

/** Extract the payload of a `SYSTEM_MESSAGE` (the text after `content=`). */
function extractSystemMessage(content: string): string {
  const idx = content.indexOf('content=');
  const body = idx >= 0 ? content.slice(idx + 'content='.length) : content;
  return body.replace(/<\/?SYSTEM_MESSAGE>/g, '').trim();
}

/** Absolute path referenced by a `file://…` link in a tool-result record. */
function extractFilePath(content: string): string {
  const m = content.match(/file:\/\/(\/[^\s`)]+)/);
  return m?.[1] ?? '';
}

/** First line of a subagent prompt, truncated — used as the correlation key AND label. */
export function subagentLabel(prompt: string): string {
  const line = prompt.trim().split('\n')[0]?.trim() ?? '';
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

// --- images -----------------------------------------------------------------

/** Absolute image paths listed in a USER_INPUT metadata blob, one per bullet line.
 *  Accepts POSIX (`/…`) and Windows (`C:\…`) paths, including spaces. */
function extractImagePaths(content: string): string[] {
  const out: string[] = [];
  // Horizontal whitespace only: `\s` spans newlines, which makes a run of blank lines quadratic.
  const re = /^[ \t]*-[ \t]+(.+\.(?:png|jpe?g|gif|webp))[ \t]*\r?$/gim;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) if (m[1]) out.push(m[1].trim());
  return out;
}

/** Every image path a USER_INPUT lists: its metadata bullets, then its `media[].uri`s. */
function listedImagePaths(r: AntigravityRecord): string[] {
  const media = (Array.isArray(r.media) ? r.media : [])
    .map((m) => str(rec(m).uri).trim())
    .filter((uri) => IMAGE_MIME[extname(uri).toLowerCase()] !== undefined);
  return [...extractImagePaths(str(r.content)), ...media];
}

/**
 * Candidate paths, relative to the conversation dir, for one listed image. The
 * listed path is absolute on whichever machine wrote it (another `$HOME`, or a
 * Windows drive), so only its tail is trusted: the part after
 * `brain/<convId>/` when present (`.user_uploaded/x.png`, or a legacy flat
 * `x.png`), else `.user_uploaded/<basename>` then `<basename>`. A candidate with
 * an empty or `..` segment is dropped.
 *
 * Containment: a candidate is read only through `resolveImageWithin(convDir, …)`
 * and synced only if `isFileWithin(convDir, …)`; both refuse a real path that
 * leaves `convDir`, so a symlinked file or `.user_uploaded/` dir pointing outside
 * is never read or uploaded.
 */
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

/**
 * Resolve a USER_INPUT's listed images to base64 `ImageBlock`s, one per file:
 * the first candidate that resolves wins, and a file listed twice (bullet and
 * `media`) is inlined once, contained as {@link imageCandidates} describes. A
 * missing, non-image, or oversized file is skipped.
 */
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

/**
 * The conversation-dir paths {@link userImageBlocks} may read for a transcript:
 * every candidate of every image its `USER_INPUT` records list, whether or not
 * it exists.
 */
export function uploadedImagePaths(filePath: string): string[] {
  const convId = convIdFromPath(filePath);
  const convDir = convDirFromPath(filePath);
  const out = new Set<string>();
  for (const r of readRecords(filePath)) {
    if (str(r.type) !== 'USER_INPUT') continue;
    for (const listed of listedImagePaths(r)) {
      for (const rel of imageCandidates(convId, listed)) out.add(join(convDir, rel));
    }
  }
  return [...out];
}

// --- tool mapping -----------------------------------------------------------

type ToolKind = 'read' | 'write' | 'list';

/** The typed result-record kind a raw desktop tool call expects, if any. Only a
 *  transcript that has typed result records uses it (see {@link pairGenericResults}).
 *  Keyed on the raw name, not the canonical one, so mapping a CLI tool to
 *  `Read`/`Write` can't move it onto a typed queue that never receives its result. */
function toolKind(name: string): ToolKind | null {
  if (name === 'view_file') return 'read';
  if (name === 'write_to_file') return 'write';
  if (name === 'list_dir') return 'list';
  return null;
}

/** The tool kind a result record represents (VIEW_FILE/CODE_ACTION/LIST_DIRECTORY). */
function resultKind(type: string): ToolKind | null {
  if (type === 'VIEW_FILE') return 'read';
  if (type === 'CODE_ACTION') return 'write';
  if (type === 'LIST_DIRECTORY') return 'list';
  return null;
}

/** One subagent an `invoke_subagent` call spawns, with its canonical `Task` id. */
interface SubagentSpawn {
  prompt: string;
  typeName: string;
  taskId: string;
}

/**
 * The subagents one `invoke_subagent` call spawns. The desktop app batches them
 * in `args.Subagents[]` (`Task` ids `<callId>-<k>`); the CLI spawns one per call
 * with flat `{Prompt, TypeName}` args (the `Task` takes the call id itself).
 */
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

/**
 * Map one Antigravity tool call to canonical `tool_use` block(s). `write_to_file`
 * → `Write` (feeds the Files-changed tab), `view_file`/`read_file` → `Read`,
 * `invoke_subagent` → one `Task` per spawned subagent (so `buildSubagentRuns`
 * anchors each nested run by its exact id, or by description + type), shell-like
 * tools → `Bash`; everything else passes through under its raw name (already
 * categorized by `categories.ts`).
 *
 * The CLI's `write_file`/`edit_file` become `Write`/`Edit`/`MultiEdit` only when
 * `succeeded` (their `GENERIC` result is `DONE` with no `error`, in a response
 * whose every positional call got a result): a failed, backgrounded, unanswered,
 * or unconfirmed edit passes through under its raw name, so it renders but never
 * reaches Files changed (Copilot's success-only rule).
 * `write_to_file` keeps mapping unconditionally: its typed `CODE_ACTION` result
 * carries no status.
 */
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

/** Synthesize a call+result pair for a result record that had no preceding call. */
function synthToolUse(kind: ToolKind, content: string, id: string): ToolUseBlock {
  const name = kind === 'read' ? 'Read' : kind === 'write' ? 'Write' : 'list_dir';
  const path = extractFilePath(content);
  return { type: 'tool_use', id, name, input: name === 'list_dir' ? { path } : { file_path: path } };
}

// --- tool ids and GENERIC pairing -------------------------------------------

/**
 * Every record's tool-call ids, in file order: `<convId>-s<step>-c<call>` from the
 * record's `step_index`, or `<convId>-p<filePos>-c<call>` when it has none (a
 * distinct prefix, so it can't collide with a real step). A `step_index` shared by
 * several records becomes `-s<step>.<filePos>`, keeping ids unique per file.
 * Derived from the record alone, so the subagent scan and the parse name a call
 * identically without replaying each other. A legacy `invoke_subagent` appends
 * `-<k>` per spawned subagent (`toolUseBlocks`).
 */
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

/** A record with its position in the file (the key {@link toolCallIds} uses). */
export interface OrderedRecord {
  r: AntigravityRecord;
  pos: number;
}

/** Records in thread order: by `step_index`, falling back to file (append) order
 *  for a record without a usable one — so a step-less line keeps its position
 *  instead of being hoisted to 0. */
export function orderRecords(records: readonly AntigravityRecord[]): OrderedRecord[] {
  const key = ({ r, pos }: OrderedRecord): number => (isStep(r.step_index) ? r.step_index : pos);
  return records.map((r, pos) => ({ r, pos })).sort((a, b) => key(a) - key(b));
}

/** What a `GENERIC` record says about the call it answers. */
export interface GenericResult {
  /** The record's content verbatim (its `error` text when the content is empty). */
  content: string;
  /** `DONE`, `RUNNING` for a call sent to the background, or `ERROR`. */
  status: string;
  /** The record carries an `error` field: the call failed. */
  hasError: boolean;
}

export interface GenericPairing {
  /** Call id (from {@link toolCallIds}) → the `GENERIC` record that answered it. */
  results: Map<string, GenericResult>;
  /** File position of a paired `GENERIC` record → the call id it answers. */
  answerTo: Map<number, string>;
  /** The transcript has typed result records (desktop format), so typed-name
   *  calls wait on their kind's queue instead of the positional one. */
  typedResults: boolean;
  /** File positions of the responses that got fewer `GENERIC` results than they
   *  had positional calls. Nothing names the call a result answers, so a missing
   *  one leaves every pairing in that response unconfirmed. */
  partlyAnswered: Set<number>;
}

/**
 * Pair CLI `GENERIC` result records with their calls. A `PLANNER_RESPONSE` with N
 * calls is followed by one `GENERIC` per call, in call order, and nothing names
 * the call — so pairing is positional. Each response REPLACES the open queue with
 * its calls that expect no typed record (a call left open by a cancel must not
 * shift the next response's results), each `GENERIC` answers the head, and a
 * `USER_INPUT` empties it. A `GENERIC` with no open call stays unpaired.
 *
 * The typed/positional split is decided per file: a transcript with no typed
 * result record (CLI) answers every call with a `GENERIC`, `list_dir` and
 * `view_file` included, so every call takes a positional slot there.
 */
export function pairGenericResults(ordered: readonly OrderedRecord[], ids: string[][]): GenericPairing {
  const results = new Map<string, GenericResult>();
  const answerTo = new Map<number, string>();
  const typedResults = ordered.some(({ r }) => resultKind(str(r.type)) !== null);
  /** Response position → its positional call ids. */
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

// --- parse ------------------------------------------------------------------

export interface AntigravitySession {
  /** Indexing key: the root conversation id (the parent, for a subagent). */
  sessionId: string;
  /** This transcript's own conversation id. */
  convId: string;
  cwd: string;
  isSidechain: boolean;
  model: string | null;
  events: (UserEvent | AssistantEvent | SystemEvent)[];
}

/**
 * Parse one `transcript_full.jsonl` into Claude-shaped events, re-parented under
 * its root conversation when it is a subagent. `resolveImages` (loadSession only)
 * reads uploaded-image bytes off disk; the index path leaves it off.
 */
export function parseAntigravitySession(
  filePath: string,
  opts: { resolveImages?: boolean } = {},
): AntigravitySession {
  const convId = convIdFromPath(filePath);
  const convDir = convDirFromPath(filePath);
  const ctx = getContext(appDataDirFromPath(filePath));

  const isSidechain = ctx.subagents.has(convId);
  const sessionId = isSidechain ? rootConvId(convId, ctx.subagents) : convId;
  const cwd = ctx.history.get(sessionId) ?? ANTIGRAVITY_UNKNOWN_CWD;
  const resolveImages = opts.resolveImages ?? false;

  const raw = readRecords(filePath);
  const ids = toolCallIds(convId, raw);
  const records = orderRecords(raw);
  const generic = pairGenericResults(records, ids);

  const events: (UserEvent | AssistantEvent | SystemEvent)[] = [];
  let seq = 0;
  let orphanSeq = 0;
  let prevUuid: string | null = null;
  // A row's model: the latest `<USER_SETTINGS_CHANGE>` display name until a
  // response carries a model id, then the latest id. Display names that follow
  // an id are ignored, so rows from the first id on name no display name.
  let model: string | null = null;
  let modelFromResponse = false;
  // Zero-padded so uuids sort in append order: `created_at` has whole-second
  // resolution, and the context query breaks a ts tie by uuid DESC.
  const nextUuid = (): string => `${convId}-${String(seq++).padStart(6, '0')}`;
  const nextOrphanId = (): string => `${convId}-orphan-${orphanSeq++}`;
  const envelope = (ts: string): Pick<
    UserEvent,
    'sessionId' | 'timestamp' | 'cwd' | 'isSidechain'
  > => ({ sessionId, timestamp: ts, cwd, isSidechain });

  const pending: Record<ToolKind, string[]> = { read: [], write: [], list: [] };
  // Call id → the tool_use block its GENERIC result attaches to. A legacy
  // multi-subagent `invoke_subagent` emits several Task blocks for one call; its
  // single result goes to the first.
  const genericTarget = new Map<string, string>();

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
    // A response's usage stays on its own row, even with no block to show:
    // moving it to another row would break the prompt-sized context.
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
      // Only a resume-from-compaction checkpoint is a real compaction; empty ones
      // and the legacy `{{ CHECKPOINT n }}` truncation scaffolding are skipped.
      if (!content.trimStart().startsWith(COMPACTION_PREFIX)) continue;
      const summary = /<summary>([\s\S]*?)<\/summary>/.exec(content)?.[1]?.trim() || content.trim();
      const preTokens = tokens(r.input_tokens) + tokens(r.cache_read_tokens);
      // Like pi, the boundary sits beside the conversation: prevUuid is not advanced.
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
      // A new user turn ends any prior tool loop; drop unmatched pending calls so
      // a later same-kind result can't attach across the turn boundary.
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
        else if (tubs[0]) genericTarget.set(id, tubs[0].id);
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
        // Orphan write result: the written content isn't in the result record, so
        // don't synthesize a canonical Write (it would render a blank/emptied diff
        // in the Files-changed tab). Surface the result text instead.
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
      // A subagent's first record is its prompt, sent by the parent conversation
      // (a bare conv id). Every other notice (a task finished or canceled, a
      // subagent's result) is harness traffic: the wrapper makes the UI collapse
      // it and keeps it out of the fallback title, and the model answers it.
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
        const failed = result.status === 'ERROR' || result.hasError;
        emitUser(ts, [
          { type: 'tool_result', tool_use_id: target, content: result.content, ...(failed ? { is_error: true } : {}) },
        ]);
        continue;
      }
    }

    // An unpaired GENERIC and any unknown record: surface its text on the side
    // that produced it.
    if (content) {
      if (str(r.source) === 'USER_EXPLICIT') emitUser(ts, [{ type: 'text', text: content }]);
      else emitAssistant(ts, [{ type: 'text', text: content }]);
    }
  }

  return { sessionId, convId, cwd, isSidechain, model, events };
}

// --- canonical index rows ---------------------------------------------------


/** Flatten a parsed session into canonical index rows for one file. */
export function toCanonicalRows(session: AntigravitySession, filePath: string): CanonicalRow[] {
  return session.events.map((e) => {
    if (e.type === 'system') {
      const preTokens = e.compactMetadata?.preTokens;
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
        preTokens !== undefined ? { preTokens } : {},
      );
    }
    const msg = e.message;
    const usage = e.type === 'assistant' ? e.message.usage : undefined;
    const content = Array.isArray(msg.content) ? msg.content : [];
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
      input_tokens: tokens(usage?.input_tokens),
      output_tokens: tokens(usage?.output_tokens),
      cache_read_tokens: tokens(usage?.cache_read_input_tokens),
      cache_write_tokens: tokens(usage?.cache_creation_input_tokens),
      cache_write_1h_tokens: 0,
      service_tier: null,
      speed: null,
      is_sidechain: session.isSidechain,
      tool_use_count: content.filter((b) => b.type === 'tool_use').length,
      tool_names: toolNamesCsv(content),
      // Only a GENERIC result can fail (status `ERROR` or an `error` field);
      // typed desktop records carry no status and always count as successes.
      tool_error_count: toolErrorCount(content),
      tool_error_text: toolErrorText(content),
      skill_names: skillNamesCsv(content),
      subagent_names: subagentNamesCsv(content),
      text_content: text,
    };
  });
}
