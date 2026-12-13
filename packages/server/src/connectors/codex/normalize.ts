/**
 * Codex rollout → canonical thread normalizer.
 *
 * A Codex session (`rollout-*.jsonl`) spreads its data across record types:
 * `session_meta` (id, cwd), `turn_context` (model, per turn), `response_item`
 * (the transcript), `event_msg/token_count` (per-turn token usage), and
 * `compacted` (a context compaction → a synthetic `compact_boundary`). This
 * parses one rollout into Claude-shaped `RawEvent[]` — assistant/user turns whose
 * `message.content` carries text / thinking / tool_use / tool_result blocks — so
 * the existing thread assembler and the canonical index row builder both reuse it.
 *
 * Grouping: consecutive assistant-side items (assistant message, reasoning,
 * function_call, custom_tool_call, *_search_call) coalesce into one assistant
 * turn; user-side items (user message, *_call_output) coalesce into one user
 * turn. `developer` messages (the system prompt) are dropped. Tokens from
 * `token_count` are attributed to the most recent assistant turn.
 *
 * Subagents: a `thread_source: "subagent"` rollout is a separate file linked to
 * its parent via `source.subagent.thread_spawn.parent_thread_id`; it is re-keyed
 * to the ROOT thread id (`is_sidechain: true`) so it folds into the parent
 * session, and the parent's `spawn_agent` call becomes a canonical `Task` block
 * the nested run anchors to. Internal approval-review rollouts marked as
 * `source.subagent.other: "guardian"` are omitted from sessions, threads, and
 * search (`parseRollout` returns null for them, same as an unreadable file), but
 * their token usage is still counted: {@link parseGuardianRollout} re-keys their
 * `event_msg/token_count` usage to the top-level `parent_thread_id` (a top-level
 * field here, unlike the subagent's nested `thread_spawn.parent_thread_id`) as
 * content-empty rows, priced at the parent thread's model at review time since
 * their own `codex-auto-review` model has no client-side rate.
 */

import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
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
import { mcpToolName, nestedToolNamesCsv, toolNamesCsv } from '../tool-names.js';
import { skillNamesCsv } from '../skill-names.js';
import { subagentNamesCsv } from '../subagent-names.js';
import { toolErrorCount, toolErrorText } from '../tool-errors.js';
import { compactionRow, type CanonicalRow } from '../canonical.js';
import { segmentsUnder } from '../sync-files.js';
import { num, rec, str } from '../json.js';

interface CodexLine {
  type?: string;
  payload?: Record<string, unknown>;
  timestamp?: string;
}

/**
 * One normalized event: a conversational turn, or the synthetic
 * `compact_boundary` marker a top-level `compacted` record becomes.
 */
export type CodexEvent = UserEvent | AssistantEvent | SystemEvent;

export interface CodexSession {
  /** Own thread id — the correlation key `loadSession` splits files by. */
  sessionId: string;
  /** Indexing key: the ROOT thread id (the top-level ancestor, for a subagent). */
  indexSessionId: string;
  /** True for a `thread_source: "subagent"` rollout (re-parented under the root). */
  isSidechain: boolean;
  /** `thread_spawn.agent_role` for a subagent rollout (fallback agentType). */
  agentRole?: string;
  /** Current Codex's canonical task path from `thread_spawn.agent_path`. */
  agentPath?: string;
  /** `thread_spawn.parent_thread_id` — the thread that made the spawning call.
   *  Equals the root only at depth 1; deeper, it names another subagent. */
  parentThreadId?: string;
  cwd: string;
  gitBranch?: string;
  /** `model_provider` from session_meta — session-level, applied to every
   *  assistant row (e.g. 'openai'). */
  modelProvider?: string;
  events: CodexEvent[];
  /** Legacy child thread id OR current canonical task path → exact Task
   *  correlation meta, recovered from this rollout's `spawn_agent` calls. */
  spawnedAgents: Map<string, { description: string; agentType: string; toolUseId: string }>;
  /** `exec` call id → the `mcp__<server>__<tool>` names of the MCP calls its
   *  script made (`McpToolCall` items), the row's `nested_tool_names`. */
  nestedMcpCalls: Map<string, string[]>;
}

/** Mutable per-turn token accumulator (assignable to {@link MessageUsage}). */
interface CodexUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  /** `'fast'` when accumulated while the tracked service tier was `priority`. */
  speed?: string;
  [k: string]: number | string | undefined;
}
const zeroUsage = (): CodexUsage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
});


/** Coerce to a record, else `{}` (arrays are not records). */

// --- rollout discovery + subagent linkage -------------------------------------

/** A discovered rollout file with change-detection stats. */
export interface RolloutFile {
  path: string;
  mtimeMs: number;
  size: number;
}

/** The most recent {@link listRollouts} walk of each root in this process,
 *  keyed by root path and reused by {@link getCodexContext} so a pass walks
 *  each root once. */
const lastRollouts = new Map<string, RolloutFile[]>();

/** Recursively collect every `rollout-*.jsonl` under one sessions root. */
export function listRollouts(rootPath: string): RolloutFile[] {
  const out: RolloutFile[] = [];
  const walk = (dir: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        try {
          const st = statSync(full);
          out.push({ path: full, mtimeMs: Math.floor(st.mtimeMs), size: st.size });
        } catch {
          /* file vanished between readdir and stat; ignore */
        }
      }
    }
  };
  walk(rootPath);
  // A root nested in this one, or containing it, is a stale walk (the sessions
  // dir setting moved) — drop it so it can never shadow the root just walked.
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

/**
 * The sessions root that holds `filePath`: the deepest root walked in this
 * process or the local sessions dir. A file under neither (a root not yet
 * discovered in this process) falls back to the dir above its Codex
 * `YYYY/MM/DD` path, then to the local sessions dir — never to the file's own
 * dir, which could be any tree.
 */
function rootOf(filePath: string): string {
  let best: string | null = null;
  for (const root of [...lastRollouts.keys(), codexSessionsDir()]) {
    if (isWithin(root, filePath) && (best === null || root.length > best.length)) best = root;
  }
  if (best !== null) return best;
  const m = dirname(filePath).match(/^(.*)[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}$/);
  return m?.[1] || codexSessionsDir();
}

/** Read a file's first line (the `session_meta` record) without loading the whole
 *  rollout — the line can be tens of KB (it embeds the base instructions), so read
 *  in chunks up to a 1 MiB cap. */
function firstLine(path: string): string {
  const CHUNK = 64 * 1024;
  const CAP = 1024 * 1024;
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return '';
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
    return '';
  } finally {
    closeSync(fd);
  }
}

/** Cross-file subagent linkage: subagent thread id → parent thread id. */
interface CodexContext {
  parents: Map<string, string>;
  /** Every rollout's own thread id → its file path, from the same first-line
   *  read as {@link parents} — how a guardian row resolves its PARENT's file
   *  (see {@link parentModelAt}) without a second directory walk. */
  paths: Map<string, string>;
}

/** Per-root memo of {@link getCodexContext}, keyed by root path. */
const ctxCache = new Map<string, { fp: string; ctx: CodexContext }>();

/** Cheap fingerprint: every rollout's (path, mtime, size). */
function fingerprint(files: RolloutFile[]): string {
  return files
    .map((f) => `${f.path}:${f.mtimeMs}:${f.size}`)
    .sort()
    .join('|');
}

/**
 * The memoized subagent parent-map (from each rollout's `session_meta` line)
 * for the root that holds `filePath` ({@link rootOf}), so a mirror's
 * subagents link only to parents in the same root. It reuses this pass's walk
 * in {@link lastRollouts} so N subagent rollouts still cost one walk per
 * root; the read path can therefore lag one poll interval behind a newly
 * spawned grandchild, until the next `discover()`.
 */
export function getCodexContext(filePath: string): CodexContext {
  const root = rootOf(filePath);
  const files = lastRollouts.get(root) ?? listRollouts(root);
  const fp = fingerprint(files);
  const cached = ctxCache.get(root);
  if (cached && cached.fp === fp) return cached.ctx;
  const parents = new Map<string, string>();
  const paths = new Map<string, string>();
  for (const f of files) {
    let meta: Record<string, unknown>;
    try {
      meta = rec(rec(JSON.parse(firstLine(f.path))).payload);
    } catch {
      continue;
    }
    const id = str(meta.id) || str(meta.session_id);
    if (id) paths.set(id, f.path);
    if (str(meta.thread_source) !== 'subagent') continue;
    const spawn = rec(rec(rec(meta.source).subagent).thread_spawn);
    const parent = str(spawn.parent_thread_id);
    if (id && parent) parents.set(id, parent);
  }
  const ctx = { parents, paths };
  ctxCache.set(root, { fp, ctx });
  // The parent-model timeline cache below is keyed by path but has no
  // fingerprint of its own — tie its lifetime to this one so a rollout list
  // change (a parent rewritten, a file removed) can't serve a stale timeline.
  parentModelCache.clear();
  return ctx;
}

/** Follow the parent chain to the top-level (non-subagent) thread. Mirrors the
 *  antigravity connector's `rootConvId` (cycle-guarded, multi-level nesting). */
export function rootThreadId(id: string, parents: Map<string, string>): string {
  let cur = id;
  const guard = new Set<string>();
  while (parents.has(cur) && !guard.has(cur)) {
    guard.add(cur);
    cur = parents.get(cur)!;
  }
  return cur;
}

/**
 * Codex re-emits a `token_count` whose running `total_token_usage` has not moved
 * (no new API call); its `last_token_usage` repeats the previous call's and must
 * not be billed again. A snapshot without a total can't be compared and counts.
 */
function repeatsPreviousTotal(info: Record<string, unknown> | null, prev: { total: string | null }): boolean {
  const total = info?.total_token_usage ? JSON.stringify(info.total_token_usage) : null;
  const repeated = total !== null && total === prev.total;
  prev.total = total;
  return repeated;
}

/** One `turn_context` model change in a parent rollout, in file (chronological)
 *  order. */
interface ParentModelPoint {
  ts: string;
  model: string;
}

/**
 * Per-process cache of a parent rollout's `turn_context` timeline, keyed by
 * path — guardian rollouts commonly share a parent, and re-reading it per
 * guardian file would cost one extra full-file parse each. Cleared whenever
 * {@link getCodexContext} rebuilds (see there); a parent's PAST `turn_context`
 * records never change once written, so serving a timeline built earlier in a
 * pass can't mis-price a guardian row that pass already read.
 */
const parentModelCache = new Map<string, ParentModelPoint[]>();

/** The parent rollout's chronological `turn_context.payload.model` timeline.
 *  An unreadable/missing parent yields an empty timeline (cached too, so a
 *  permanently orphaned guardian doesn't retry the read every prepare()). */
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

/**
 * The parent thread's model at (or immediately before) `ts`: the last
 * `turn_context` record whose timestamp is ≤ `ts`, falling back to the
 * parent's FIRST recorded model when none precede it (a guardian review can
 * start before the parent's own first turn_context is written). Null when the
 * parent rollout is missing or records no model at all — the caller then
 * leaves the row unpriced, falling through to its own model chain.
 */
function parentModelAt(parentPath: string, ts: string): string | null {
  const points = parentModelTimeline(parentPath);
  if (points.length === 0) return null;
  let best: string | null = null;
  for (const p of points) {
    if (p.ts > ts) break; // chronological file order — nothing further can precede ts
    best = p.model;
  }
  return best ?? points[0]!.model;
}

/**
 * Normalize a Codex "guardian" auto-review rollout's token usage — the token
 * usage `parseRollout` intentionally discards by returning null for it (see
 * the module doc). Its `codex-auto-review` model is a backend alias with no
 * client-side rate, so each usage row is priced at the PARENT thread's model
 * at review time instead ({@link parentModelAt}), via the `pricing_model`
 * override. Returns null for a non-guardian or unreadable rollout — the caller
 * (`prepare()`) then falls back to `[]`, same as any other unreadable file.
 */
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
    } catch {
      /* tolerate a corrupt/partial trailing line */
    }
  }

  const meta = lines.find((l) => l.type === 'session_meta')?.payload ?? {};
  const subagentSource = rec(rec(meta.source).subagent);
  if (str(subagentSource.other) !== 'guardian') return null;

  const sessionId = str(meta.id) || str(meta.session_id) || sessionIdFromPath(path);
  const cwd = str(meta.cwd);
  // Unlike an ordinary subagent's nested `source.subagent.thread_spawn`, a
  // guardian names its parent with a TOP-LEVEL `parent_thread_id` and no spawn
  // call links back from the parent — see the module doc.
  const parentThreadId = str(meta.parent_thread_id) || undefined;
  const ctx = getCodexContext(path);
  const indexSessionId = parentThreadId ? rootThreadId(parentThreadId, ctx.parents) : sessionId;
  const parentPath = parentThreadId ? ctx.paths.get(parentThreadId) : undefined;
  const modelProvider = str(meta.model_provider) || undefined;

  const rows: CanonicalRow[] = [];
  let model = '';
  let seq = 0;
  const lastTotal = { total: null as string | null };
  for (const line of lines) {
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
    rows.push({
      file_path: path,
      session_id: indexSessionId,
      uuid: `${sessionId}-guardian-${seq++}`,
      parent_uuid: null,
      role: 'assistant',
      type: 'assistant',
      ts,
      cwd,
      git_branch: null,
      model: model || null,
      provider: modelProvider ?? null,
      pricing_model: parentPath ? parentModelAt(parentPath, ts) : null,
      input_tokens: Math.max(0, input - cached),
      output_tokens: num(last.output_tokens),
      cache_read_tokens: cached,
      cache_write_tokens: 0,
      cache_write_1h_tokens: 0,
      service_tier: null,
      speed: null,
      // No thread is ever assembled from these rows (parseRollout stays null
      // for guardian files, so loadSession never sees this file) — is_sidechain
      // just keeps them out of main-thread-only aggregates (context, titles).
      is_sidechain: true,
      // Excludes this row from sessions.message_count/has_sidechain — it's
      // billed usage, not a turn a reader would ever see.
      usage_only: true,
      tool_use_count: 0,
      tool_names: '',
      tool_error_count: null,
      tool_error_text: null,
      skill_names: '',
      subagent_names: '',
      text_content: '',
    });
  }
  return rows;
}

/** First line of a subagent prompt, truncated — used as the correlation key AND
 *  label (mirrors the antigravity connector's `subagentLabel`). */
export function subagentLabel(prompt: string): string {
  const line = prompt.trim().split('\n')[0]?.trim() ?? '';
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

/** Strip Codex's redundant `<image …>` / `</image>` placeholder tags. */
function stripImagePlaceholders(text: string): string {
  return text.replace(/<\/?image\b[^>]*>/gi, '').trim();
}

/**
 * Build canonical content blocks from a Codex message's content items: text
 * items become text blocks (with the redundant `<image …>` placeholder — which
 * also embeds a local temp path — stripped), and `input_image`/`output_image`
 * items become image blocks rendered from their `image_url` (usually a base64
 * data URL, so self-contained). The existing frontend renders image blocks.
 */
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

/** Coerce a parsed `arguments` value to a record (Codex sends a JSON object). */
function argsRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Render one argv element for display, quoting it when it carries whitespace or
 *  quotes so the joined command stays unambiguous (and copy-runnable). */
function quoteArg(v: unknown): string {
  const s = str(v);
  return s === '' || /[\s'"\\]/.test(s) ? JSON.stringify(s) : s;
}

const SHELL_TOOLS = new Set(['exec_command', 'shell', 'local_shell', 'container.exec']);

/**
 * Map a Codex `function_call` to a canonical `tool_use` block. Codex names its
 * tools its own way — the shell tool is `exec_command` (arg `cmd`, a string) on
 * recent CLIs or `shell` / `local_shell` (arg `command`, usually an argv array,
 * sometimes nested under `action`) on older ones. The web renderer and the
 * Files-changed extractor key off the Claude tool names (`Bash`/`Read`/`Edit`/…),
 * so without this every Codex tool renders as raw JSON with no syntax
 * highlighting. Canonicalize the shell tool to `Bash` (mirrors the
 * pi/copilot/opencode connectors) and `spawn_agent` to `Task` (its
 * `description`/`subagent_type` anchor the child rollout's nested run — see
 * `buildSubagentRuns`); other tools (`update_plan`, `write_stdin`, `wait_agent`,
 * MCP tools, …) — and any shell/spawn call whose payload we can't recover (e.g.
 * unparseable `arguments`) — pass through under their raw name so the payload
 * stays visible rather than collapsing to an empty block.
 */
function codexToolUse(name: string, input: unknown, id: string): ToolUseBlock {
  if (SHELL_TOOLS.has(name)) {
    const args = argsRecord(input);
    const action = argsRecord(args.action);
    // `||` (not `??`) so an empty `cmd` falls through to a populated `command`.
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

/**
 * Decode Codex tool output at the format boundary. Older rollouts store one
 * string; current rollouts store an ordered array of text items. Preserve text
 * bytes exactly, while keeping unfamiliar structured items visible as JSON
 * instead of silently coercing them to an empty string.
 */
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

/** The shell tool's exec-output envelope (`Chunk ID: … / Wall time: … / Process
 *  exited with code N / … / Output:`) — group 1 is the exit code, group 2 the
 *  captured stdout. */
const EXEC_ENVELOPE_RE =
  /^Chunk ID: [^\n]*\nWall time: [^\n]*\nProcess exited with code (-?\d+)\n(?:[^\n]*\n)*?Output:\n?([\s\S]*)$/;

/** The exec envelope's exit code, or null when the output carries no envelope
 *  (nothing to conclude — a failure there is unknowable, not absent). */
function execExitCode(output: string): number | null {
  const m = output.match(EXEC_ENVELOPE_RE);
  return m ? Number(m[1]) : null;
}

/**
 * Strip Codex's exec-output envelope down to the captured stdout, so a command's
 * output renders clean — and, for a file read (`cat`/`sed`/…), highlights like a
 * file. A non-zero exit keeps the full envelope (the exit code is then the failure
 * signal), and non-envelope output passes through untouched.
 */
function stripExecEnvelope(output: string): string {
  const m = output.match(EXEC_ENVELOPE_RE);
  if (!m) return output;
  return Number(m[1]) === 0 ? m[2]! : output;
}

/** The `apply_patch`-style custom-tool output envelope (`Exit code: N / Wall
 *  time: … / Output:`) — group 1 is the exit code, group 2 the captured output. */
const CUSTOM_ENVELOPE_RE = /^Exit code: (-?\d+)\nWall time: [^\n]*\n(?:[^\n]*\n)*?Output:\n?([\s\S]*)$/;
const SCRIPT_ENVELOPE_RE = /^Script (completed|failed)\nWall time:? [^\n]*\nOutput:\n?([\s\S]*)$/;
/** An `exec` script that yielded and keeps running; group 1 is the cell a later `wait` names. */
const YIELD_RE = /^Script running with cell ID (\S+)/;

/**
 * Strip the custom-tool output envelope down to the captured output on success —
 * the same rationale as {@link stripExecEnvelope}, which handles the different
 * `Chunk ID:` envelope of the shell tool. A non-zero exit keeps the full envelope.
 */
function stripCustomEnvelope(output: string): string {
  const m = output.match(CUSTOM_ENVELOPE_RE);
  if (!m) return output;
  return Number(m[1]) === 0 ? m[2]! : output;
}

// --- apply_patch → canonical edit blocks -------------------------------------

interface Hunk {
  oldText: string;
  newText: string;
}

interface PatchFile {
  op: 'add' | 'update' | 'delete';
  path: string;
  hunks: Hunk[];
}

interface JsToken {
  kind: 'identifier' | 'string' | 'punctuation';
  value: string;
}

const JS_IDENTIFIER_START = /[A-Za-z_$]/;
const JS_IDENTIFIER_PART = /[A-Za-z0-9_$]/;
const HEX = /^[0-9a-f]+$/i;

/** Decode one JavaScript string literal without evaluating rollout code. */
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
    // JavaScript treats an unknown escape as the escaped character itself.
    value += escaped;
  }
  return null;
}

/**
 * Tokenize only the JavaScript subset needed to recognize a static
 * `tools.apply_patch` invocation. Regex literals and malformed strings make the
 * whole program ineligible; falling back to raw `exec` is safer than guessing.
 */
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

/**
 * Recover exactly one statically expressed nested patch from the current Codex
 * `exec` wrapper. Only a direct string argument or a preceding top-level
 * `const name = <string>` binding is eligible; arbitrary JavaScript is never
 * evaluated.
 */
function nestedApplyPatch(source: string): string | null {
  const tokens = staticJsTokens(source);
  if (!tokens) return null;
  const values = tokens.map((token) => token.value);

  // text(await tools.apply_patch("..."));
  if (
    tokens.length === 11 &&
    values.join('\0') ===
      ['text', '(', 'await', 'tools', '.', 'apply_patch', '(', tokens[7]!.value, ')', ')', ';'].join('\0') &&
    tokens[7]!.kind === 'string'
  ) {
    return tokens[7]!.value;
  }

  // const patch = "..."; text(await tools.apply_patch(patch));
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

/**
 * Parse Codex's V4A `apply_patch` envelope (`*** Begin Patch` / `*** Add File:` /
 * `*** Update File:` (+ optional `*** Move to:`) / `*** Delete File:` /
 * `*** End Patch`) into per-file sections. Within a section, `@@` starts a hunk
 * (content may also start one implicitly), ` ` = context, `-` = removed,
 * `+` = added — the same hunk semantics as the opencode connector's unified-diff
 * parser. Returns `[]` when the text isn't a patch (the caller then falls back to
 * a raw passthrough block).
 */
function parseApplyPatch(patch: string): PatchFile[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  if (!lines.some((l) => l.startsWith('*** Begin Patch'))) return [];
  const files: PatchFile[] = [];
  // Holders (not bare `let`s) so reads aren't reset by closure mutation in CFA.
  const fileRef: { cur: PatchFile | null } = { cur: null };
  const hunkRef: { cur: { old: string[]; neu: string[] } | null } = { cur: null };
  const flushHunk = (): void => {
    if (fileRef.cur && hunkRef.cur) {
      fileRef.cur.hunks.push({
        oldText: hunkRef.cur.old.join('\n'),
        newText: hunkRef.cur.neu.join('\n'),
      });
    }
    hunkRef.cur = null;
  };
  const openFile = (op: PatchFile['op'], path: string): void => {
    flushHunk();
    fileRef.cur = { op, path: path.trim(), hunks: [] };
    files.push(fileRef.cur);
  };
  for (const line of lines) {
    if (line.startsWith('*** Begin Patch') || line.startsWith('*** End Patch')) {
      flushHunk();
      fileRef.cur = null;
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\*\*\* Add File: (.+)$/))) {
      openFile('add', m[1]!);
      continue;
    }
    if ((m = line.match(/^\*\*\* Update File: (.+)$/))) {
      openFile('update', m[1]!);
      continue;
    }
    if ((m = line.match(/^\*\*\* Delete File: (.+)$/))) {
      openFile('delete', m[1]!);
      continue;
    }
    if ((m = line.match(/^\*\*\* Move to: (.+)$/))) {
      // A rename: the Files-changed tab should show the resulting path.
      if (fileRef.cur) fileRef.cur.path = m[1]!.trim();
      continue;
    }
    if (line.startsWith('*** ')) continue; // e.g. `*** End of File`
    if (!fileRef.cur || fileRef.cur.op === 'delete') continue;
    if (line.startsWith('@@')) {
      flushHunk();
      hunkRef.cur = { old: [], neu: [] };
      continue;
    }
    const tag = line[0];
    if (tag !== ' ' && tag !== '-' && tag !== '+') continue;
    if (!hunkRef.cur) hunkRef.cur = { old: [], neu: [] }; // implicit hunk (V4A allows no `@@`)
    const body = line.slice(1);
    if (tag === ' ') {
      hunkRef.cur.old.push(body);
      hunkRef.cur.neu.push(body);
    } else if (tag === '-') {
      hunkRef.cur.old.push(body);
    } else {
      hunkRef.cur.neu.push(body);
    }
  }
  flushHunk();
  return files.filter((f) => f.path);
}

/** A concise per-file status for a fanned-out apply_patch result (mirrors the
 *  opencode connector — avoids repeating the multi-file summary on every block). */
function patchFileStatus(f: PatchFile): string {
  const verb = f.op === 'add' ? 'Created' : f.op === 'delete' ? 'Deleted' : 'Updated';
  return `${verb} ${f.path}`;
}

/** One parsed patch file → a canonical Write/Edit/MultiEdit tool_use block
 *  (the names + `file_path` input the Files-changed tab keys off). */
function patchFileToolUse(f: PatchFile, id: string): ToolUseBlock {
  if (f.op === 'add') {
    const content = f.hunks
      .map((h) => h.newText)
      .filter((t) => t.length > 0)
      .join('\n');
    return { type: 'tool_use', id, name: 'Write', input: { file_path: f.path, content } };
  }
  if (f.op === 'delete') {
    // V4A deletions carry no body, so there is no old content to show — an empty
    // Edit still registers the file in the Files-changed tab.
    return { type: 'tool_use', id, name: 'Edit', input: { file_path: f.path, old_string: '', new_string: '' } };
  }
  const edits = f.hunks.map((h) => ({ old_string: h.oldText, new_string: h.newText }));
  return { type: 'tool_use', id, name: 'MultiEdit', input: { file_path: f.path, edits } };
}

/** Session id from the filename: `rollout-<ts>-<uuid>.jsonl`. */
function sessionIdFromPath(path: string): string {
  const m = basename(path).match(/rollout-.*-([0-9a-f-]{36})\.jsonl$/i);
  return m?.[1] ?? basename(path).replace(/\.jsonl$/, '');
}

/** Parse a Codex rollout file into a Claude-shaped session, or null if unreadable. */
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
    } catch {
      /* tolerate a corrupt/partial trailing line */
    }
  }

  const meta = lines.find((l) => l.type === 'session_meta')?.payload ?? {};
  const subagentSource = rec(rec(meta.source).subagent);
  // The structural source marker is stable across Codex's legacy `subagent`
  // and current `guardian_review` thread-source labels.
  if (str(subagentSource.other) === 'guardian') {
    return null;
  }
  const sessionId = str(meta.id) || sessionIdFromPath(path);
  const cwd = str(meta.cwd);
  const git = meta.git as Record<string, unknown> | undefined;
  const gitBranch = git ? str(git.branch) || str(git.ref) || undefined : undefined;
  const modelProvider = str(meta.model_provider) || undefined;

  // A `thread_source: "subagent"` rollout is re-parented under its ROOT thread
  // (multi-level: walk the cross-file parent map), so it folds into the parent
  // session in the index instead of surfacing as its own top-level session.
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
      indexSessionId = rootThreadId(parentId, getCodexContext(path).parents);
    }
  }

  const events: CodexEvent[] = [];
  let seq = 0;
  let wsSeq = 0;
  let prevUuid: string | null = null;
  let model = '';
  // `priority` = fast-mode (OpenAI's premium service tier); tracked across
  // `turn_context`/`thread_settings_applied` records and applied to every
  // `token_count` usage delta until it changes again.
  let serviceTier: string | undefined;

  // spawn_agent correlation: call_id → Task meta (set at the call), promoted to
  // spawnedAgents keyed by the child thread id when the output names it.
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
  // apply_patch fan-out: call_id → live block references plus enough original
  // call data to demote failed/unconfirmed edits back to raw passthrough.
  const patchFanout = new Map<string, {
    blocks: ToolUseBlock[];
    statuses: string[];
    passthroughName: string;
    passthroughInput: Record<string, unknown>;
    requiresExecSuccess: boolean;
  }>();
  // `exec` calls still waiting for their output, in call order: an
  // `McpToolCall` item is written between its script's call and output. A
  // script that outlives its call yields (`Script running with cell ID <n>`)
  // and keeps running, its items landing until a `wait` on that cell reports
  // it finished; those execs stay in `runningExecs` until then.
  const openExecCalls: string[] = [];
  const runningExecs: string[] = [];
  const execByCell = new Map<string, string>();
  const cellByWait = new Map<string, string>();
  const nestedMcpCalls = new Map<string, string[]>();

  // Open turn buffer; flushed when the conversation side flips.
  let side: 'assistant' | 'user' | null = null;
  let blocks: ContentBlock[] = [];
  let turnTs = '';
  // Holder (not a bare `let`) so reads aren't reset by closure mutation in CFA.
  const usageRef: { current: CodexUsage | null } = { current: null };
  const lastTotal = { total: null as string | null };

  const flush = (): void => {
    if (!side || blocks.length === 0) {
      side = null;
      blocks = [];
      return;
    }
    const uuid = `${sessionId}-${seq++}`;
    const base = { uuid, parentUuid: prevUuid, sessionId, timestamp: turnTs, cwd, isSidechain };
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
      if (next === 'assistant') usageRef.current = zeroUsage();
    }
  };

  for (const line of lines) {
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
      }
      continue;
    }

    // A context compaction. Codex writes it three times over — this top-level
    // record, an encrypted `compaction` response item, and (current versions) a
    // `context_compacted` event — so ONLY this one becomes the marker.
    if (line.type === 'compacted') {
      flush();
      const summary = str(pl.message);
      events.push({
        uuid: `${sessionId}-${seq++}`,
        // Deliberately NOT advancing prevUuid: the boundary sits beside the
        // conversation, so the next turn still chains to the previous one.
        parentUuid: prevUuid,
        sessionId,
        timestamp: ts,
        cwd,
        isSidechain,
        type: 'system',
        subtype: 'compact_boundary',
        ...(summary ? { summary } : {}),
      } as SystemEvent);
      continue;
    }

    // An MCP call made from an `exec` script. Credited to the latest open exec
    // call, else the latest script still running after a yield; with neither
    // it came from a direct (namespaced) call, which its own block names.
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
    // The encrypted twin of the `compacted` record above — bookkeeping, never a
    // transcript block.
    if (kind === 'compaction') continue;

    if (kind === 'message') {
      const role = str(pl.role);
      if (role === 'developer') continue; // system prompt — not conversation
      open(role === 'assistant' ? 'assistant' : 'user', ts);
      for (const b of messageBlocks(pl.content)) blocks.push(b);
    } else if (kind === 'reasoning') {
      open('assistant', ts);
      // Codex persists only encrypted reasoning (no plaintext) — mirror Claude's
      // signature-only thinking block.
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
        // Legacy output names the child thread by `agent_id`; current output
        // returns the canonical task path as `task_name`, which the child stores
        // in `thread_spawn.agent_path`.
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
        } catch {
          /* unparseable spawn output — the child will render detached */
        }
      }
      // A failed shell command is the commonest Codex tool failure, and it is
      // reported ONLY by the envelope's exit code — without this the connector
      // would report a fabricated zero errors for every session.
      const exitCode = execExitCode(output);
      const isError = pl.is_error === true || (exitCode !== null && exitCode !== 0);
      blocks.push({
        type: 'tool_result',
        tool_use_id: callId,
        content: stripExecEnvelope(output),
        ...(isError ? { is_error: true } : {}),
      });
    } else if (kind === 'custom_tool_call') {
      // Direct apply_patch and the current statically recoverable exec wrapper
      // fan out to canonical edits; all other custom calls stay raw.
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
      const isError = pl.is_error === true || (exit !== null && Number(exit[1]) !== 0);
      const execSucceeded = pl.is_error === false || script?.[1] === 'completed';
      const execFailed = pl.is_error === true || script?.[1] === 'failed';
      const shouldDemote = fan?.requiresExecSuccess
        ? execFailed || !execSucceeded
        : isError;
      if (fan && shouldDemote) {
        // The patch was REJECTED — nothing on disk changed. Demote the fanned
        // canonical blocks back to their original raw passthrough (no `file_path`,
        // so the Files-changed tab never lists untouched files — the same
        // failed-edit convention as the copilot connector) and surface the full
        // error output on each.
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
        // Per-file status, NOT the shared multi-file summary (which would
        // repeat identically on every fanned-out block).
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
      // No call_id and no paired output record — render the query/action alone.
      open('assistant', ts);
      blocks.push({ type: 'tool_use', id: `${sessionId}-ws-${wsSeq++}`, name: 'web_search', input: rec(pl.action) });
    }
  }
  // A live/truncated wrapper without a paired result is not confirmed to have
  // changed disk. Keep it visible as raw exec, but never report its files.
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
  };
}


/** Flatten a parsed session into canonical index rows for one file. */
export function toCanonicalRows(session: CodexSession, filePath: string): CanonicalRow[] {
  return session.events.map((e) => {
    if (e.type === 'system') {
      // The synthetic compaction marker: a `compactions` cache row, not an event.
      return compactionRow({
        file_path: filePath,
        session_id: session.indexSessionId,
        uuid: e.uuid,
        parent_uuid: e.parentUuid,
        ts: e.timestamp,
        cwd: session.cwd,
        is_sidechain: session.isSidechain,
      });
    }
    const msg = (e as AssistantEvent | UserEvent).message;
    const content = msg.content;
    const arr = Array.isArray(content) ? content : [];
    const usage = (msg as { usage?: MessageUsage }).usage;
    const text = arr
      .map((b) =>
        b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : '',
      )
      .filter(Boolean)
      .join(' ');
    return {
      file_path: filePath,
      // The ROOT thread id — a subagent rollout indexes under its parent session.
      session_id: session.indexSessionId,
      uuid: e.uuid,
      parent_uuid: e.parentUuid,
      role: msg.role,
      type: e.type,
      ts: e.timestamp,
      cwd: session.cwd,
      git_branch: session.gitBranch ?? null,
      model: (msg as { model?: string }).model ?? null,
      provider: e.type === 'assistant' ? (session.modelProvider ?? null) : null,
      input_tokens: num(usage?.input_tokens),
      output_tokens: num(usage?.output_tokens),
      cache_read_tokens: num(usage?.cache_read_input_tokens),
      cache_write_tokens: 0,
      cache_write_1h_tokens: 0,
      service_tier: null,
      speed: usage?.speed === 'fast' ? 'fast' : null,
      is_sidechain: session.isSidechain,
      tool_use_count: arr.filter((b) => b.type === 'tool_use').length,
      tool_names: toolNamesCsv(arr),
      nested_tool_names: nestedToolNamesCsv(arr, (b) => (b.type === 'tool_use' ? session.nestedMcpCalls.get(b.id) : undefined)),
      tool_error_count: toolErrorCount(arr),
      tool_error_text: toolErrorText(arr),
      skill_names: skillNamesCsv(arr),
      subagent_names: subagentNamesCsv(arr),
      text_content: text,
    };
  });
}
