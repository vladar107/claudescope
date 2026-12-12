/**
 * FreeHand session → canonical thread normalizer.
 *
 * A FreeHand session is a directory (`~/.freehand/sessions/<id>/`). The source
 * of truth is `log/journal.jsonl`, the append-only record FreeHand's own export
 * and resume replay rebuild a conversation from (`freehand/export.py`);
 * `transcript.json` is the model's editable context and loses whatever the
 * model cut from it, so it is never read. Facts around the journal:
 *   - `session.json` — `cwd` (falls back to `project`), `created`, and the
 *     interactive `title`.
 *   - `task.md` — the first message of a headless (`freehand -p`) run, which
 *     the journal does not repeat as a `user` record.
 *   - `log/outputs/<file>` — a bash call's full output, opening with a
 *     `$ <command>` line; the `tool_result` record names it.
 *   - `images/NNNN.<ext>` — attached images in send order; each `user` record
 *     says how many it carried.
 *
 * One assistant row per `model_call` (one API request): `reasoning` records
 * (plaintext summaries) arrive BEFORE it, the reply text and tool calls AFTER
 * it. The call's usage lands on that row, so usage is per response and
 * prompt-sized. Tool calls run one at a time, so a `tool_result` (or
 * `tool_error`) closes the pending call of the same tool — the pairing
 * FreeHand's export uses; the call ids are synthesized. Calls refused before
 * running (invalid arguments, an unknown tool, a hook block) journal no result
 * and get none; a call the person interrupted is closed with a plain
 * `[interrupted …]` result, which is not an error.
 *
 * A fork (`/fork`, `--resume ID --fork`) is a new session dir holding a COPY of
 * its parent's journal, but not of its `log/outputs`. The copied records keep
 * their own usage, so every model_call row carries a `message_id` from the
 * record itself and the copies a `forked_from_session_id` — the usage election
 * then counts each billed call once — and a copied result's output is read
 * from the session dir the journal recorded.
 *
 * STRICTLY READ-ONLY with respect to ~/.freehand — files are only ever read.
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import type {
  AssistantEvent,
  ContentBlock,
  MessageUsage,
  SystemEvent,
  UserEvent,
} from '@claudescope/shared';
import { compactionRow, type CanonicalRow } from '../canonical.js';
import { num, rec, str } from '../json.js';
import { resolveImageWithin } from '../safe-image.js';
import { skillNamesCsv } from '../skill-names.js';
import { subagentNamesCsv } from '../subagent-names.js';
import { toolErrorCount, toolErrorText } from '../tool-errors.js';
import { mcpToolName, nestedToolNamesCsv, toolNamesCsv } from '../tool-names.js';
import { parseApplyPatch, patchFileStatus, patchFileToolUse } from '../v4a-patch.js';

type FreehandEvent = UserEvent | AssistantEvent | SystemEvent;

export interface FreehandSession {
  sessionId: string;
  cwd: string;
  /** `session.json.title` (interactive sessions only) — the titles aux projection. */
  title: string;
  events: FreehandEvent[];
  /** Model calls that carry usage but no thread content (FreeHand's compaction summaries). */
  usageOnly: { uuid: string; ts: string; model: string; usage: MessageUsage; messageId?: string }[];
  /** Billed-call id per assistant row uuid (see the fork note above). */
  messageIds: Map<string, string>;
  /** The parent session of a fork, and the uuids of rows built from its copied records. */
  forkedFrom: string | null;
  copiedUuids: Set<string>;
}

/** A tool result shown in the detail view is capped like FreeHand caps what the model sees. */
export const MAX_TOOL_OUTPUT_CHARS = 40_000;

/** The journal for a session dir, and the session dir of a journal path. */
export const journalPath = (sessionDir: string): string => join(sessionDir, 'log', 'journal.jsonl');
export const sessionDirOf = (path: string): string => dirname(dirname(path));

/** The journal's records, with the raw line of each (in step) for fork detection. */
function readJsonl(path: string): { records: Record<string, unknown>[]; lines: string[] } | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const records: Record<string, unknown>[] = [];
  const lines: string[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      records.push(rec(JSON.parse(t)));
      lines.push(t);
    } catch {
      /* tolerate a torn trailing line — the journal is appended live */
    }
  }
  return { records, lines };
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * A message as the person wrote it: FreeHand prefixes the first one with a
 * `<context>…</context>` block (environment, AGENTS.md, skills list), which its
 * own export strips. Only a LEADING block is removed.
 */
export function userText(text: string): string {
  if (!text.startsWith('<context>')) return text.trim();
  const end = text.indexOf('</context>');
  return end < 0 ? '' : text.slice(end + '</context>'.length).trim();
}

/** Keep the head and tail of an over-long output, as FreeHand's `truncate_middle` does. */
function truncateMiddle(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  const half = Math.floor(MAX_TOOL_OUTPUT_CHARS / 2);
  const omitted = text.length - 2 * half;
  return `${text.slice(0, half)}\n…[${omitted} characters omitted]…\n${text.slice(-half)}`;
}

const PLAIN_NAME = /^[\w.-]+$/;
const isPlainName = (name: string): boolean => PLAIN_NAME.test(name) && name !== '.' && name !== '..';

/** Bytes read of an output file; a bigger one is read as its head and tail only. */
const MAX_OUTPUT_BYTES = 4 * MAX_TOOL_OUTPUT_CHARS;

/** Read `path` (capped) only if its real path stays inside `root`, else ''. */
function readWithin(root: string, path: string): string {
  let fd: number | undefined;
  try {
    const real = realpathSync(path);
    if (!real.startsWith(realpathSync(root) + sep)) return '';
    fd = openSync(real, 'r');
    const size = fstatSync(fd).size;
    const read = (pos: number, len: number): string => {
      const buf = Buffer.alloc(len);
      return buf.subarray(0, readSync(fd!, buf, 0, len, pos)).toString('utf8');
    };
    if (size <= MAX_OUTPUT_BYTES) return read(0, size);
    const half = MAX_OUTPUT_BYTES / 2;
    return `${read(0, half)}\n…[${size - 2 * half} bytes omitted]…\n${read(size - half, half)}`;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * A bash call's output. The journal records an absolute path
 * (`<sessions>/<id>/log/outputs/<file>`); only its last two names matter — the
 * session id and the file — resolved under the sessions dir THIS session lives
 * in, so a moved home still resolves and a fork's copied record reads its
 * parent's output. The read must resolve inside that sessions dir.
 */
function bashOutput(sessionDir: string, outputRef: string, command: string): string {
  const name = basename(outputRef);
  if (!isPlainName(name)) return '';
  const root = dirname(sessionDir);
  const recorded = basename(dirname(dirname(dirname(outputRef))));
  const dir = isPlainName(recorded) ? join(root, recorded) : sessionDir;
  const text = readWithin(root, join(dir, 'log', 'outputs', name));
  const prefix = `$ ${command}\n`;
  return truncateMiddle(text.startsWith(prefix) ? text.slice(prefix.length) : text);
}

/** `images/` files in send order (FreeHand numbers them `0001.png`, …). */
function storedImages(sessionDir: string): string[] {
  try {
    return readdirSync(join(sessionDir, 'images')).sort();
  } catch {
    return [];
  }
}

/**
 * FreeHand's `model_call` usage → canonical usage. `input_tokens` includes the
 * cached and cache-write tokens for every provider it speaks to (its
 * Anthropic adapter adds them back in), while Claude semantics — which every
 * SUM assumes — keep them disjoint.
 */
export function splitUsage(r: Record<string, unknown>): MessageUsage {
  const cached = num(r.cached_tokens);
  const written = num(r.cache_write_tokens);
  return {
    input_tokens: Math.max(0, num(r.input_tokens) - cached - written),
    output_tokens: num(r.output_tokens),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: written,
  };
}

/** `bash` → canonical `Bash`; anything else keeps its native name and args. */
function toolUseBlock(id: string, tool: string, rawArgs: string): ContentBlock {
  let args: Record<string, unknown>;
  try {
    args = rec(JSON.parse(rawArgs || '{}'));
  } catch {
    return { type: 'tool_use', id, name: tool, input: { arguments: rawArgs } };
  }
  if (tool !== 'bash') return { type: 'tool_use', id, name: tool, input: args };
  return {
    type: 'tool_use',
    id,
    name: 'Bash',
    input: {
      command: str(args.command),
      ...(str(args.description) ? { description: str(args.description) } : {}),
      ...(typeof args.timeout_s === 'number' ? { timeout: args.timeout_s * 1000 } : {}),
    },
  };
}

/**
 * `freehand mcp call <server> <tool> ['<json>']`, also run as `<python> -m
 * freehand` or by path, with `--timeout` before either name. FreeHand's only
 * tool is bash, so this command is how it calls an MCP server. Groups 2 and 4
 * are the server and the tool.
 */
const MCP_CALL_RE =
  /(?<![\w.-])freehand\s+mcp\s+call\s+(?:--timeout(?:=|\s+)\S+\s+)?(['"]?)([A-Za-z0-9][\w.-]*)\1\s+(?:--timeout(?:=|\s+)\S+\s+)?(['"]?)([^\s'"`;&|()]+)\3/g;

/** The `mcp__<server>__<tool>` names of the MCP calls a Bash block's command makes. */
function freehandMcpCalls(block: ContentBlock): string[] | undefined {
  if (block.type !== 'tool_use' || block.name !== 'Bash') return undefined;
  const command = str(rec(block.input).command);
  if (!command.includes('mcp')) return undefined;
  return [...command.matchAll(MCP_CALL_RE)].map((m) => mcpToolName(m[2]!, m[4]!));
}

/**
 * The result of a legacy `apply_patch` call (older FreeHand versions; current
 * ones edit with bash). A result that does not say `ok: false` or carry an
 * `error` confirms the patch applied — FreeHand's own export reads it so — and
 * the raw call is replaced in place by one canonical edit block per file, so
 * the Files-changed tab lists it. A failed patch keeps the raw call; so do a
 * `tool_error`, an interrupt, or no result at all, which never reach here.
 */
function patchResult(
  pending: { id: string; block: ContentBlock; step: AssistantEvent },
  r: Record<string, unknown>,
): ContentBlock[] {
  const error = str(r.error);
  if (r.ok === false || error) {
    return [{ type: 'tool_result', tool_use_id: pending.id, content: error || '[patch not applied]', is_error: true }];
  }
  const files =
    pending.block.type === 'tool_use' ? parseApplyPatch(str(rec(pending.block.input).patch)) : [];
  const content = pending.step.message.content as ContentBlock[];
  const at = content.indexOf(pending.block);
  if (files.length === 0 || at < 0) {
    return [{ type: 'tool_result', tool_use_id: pending.id, content: '[patch applied]' }];
  }
  const fanned = files.map((f, i) => patchFileToolUse(f, files.length === 1 ? pending.id : `${pending.id}#${i}`));
  content.splice(at, 1, ...fanned);
  return fanned.map((b, i) => ({ type: 'tool_result', tool_use_id: b.id, content: patchFileStatus(files[i]!) }));
}

/** Whether the journal at `path` opens with `line` (reads just that many bytes). */
function opensWith(path: string, line: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(Buffer.byteLength(line) + 2);
    const head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
    const end = head.indexOf('\n');
    return (end < 0 ? head : head.slice(0, end)).trim() === line;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const opensBeforeCreated = (createdMs: number, firstTs: number): boolean =>
  createdMs > 0 && firstTs > 0 && firstTs * 1000 < Math.floor(createdMs / 1000) * 1000;

/** First journal line of each fork, by journal path; `null` for an original. */
const forkHeads = new Map<string, string | null>();

/**
 * How many earlier sibling journals open with this fork's first line (0 for an
 * original). A synced fork can land before its parent, so this goes into the
 * fork's change signal and the fork is re-read once the parent appears.
 */
export function forkParentsPresent(path: string): number {
  let head = forkHeads.get(path);
  if (head === undefined) {
    const sessionDir = sessionDirOf(path);
    let created = 0;
    try {
      created = Date.parse(str(rec(JSON.parse(readText(join(sessionDir, 'session.json')))).created));
    } catch {
      return 0;
    }
    const first = readJsonl(path)?.lines[0];
    if (!first) return 0;
    head = opensBeforeCreated(created, num(rec(JSON.parse(first)).ts)) ? first : null;
    forkHeads.set(path, head);
  }
  if (head === null) return 0;
  const line = head;
  const sessionDir = sessionDirOf(path);
  const own = basename(sessionDir);
  const root = dirname(sessionDir);
  try {
    return readdirSync(root).filter(
      (n) => n < own && isPlainName(n) && opensWith(journalPath(join(root, n)), line),
    ).length;
  } catch {
    return 0;
  }
}

/**
 * The parent of a fork and how many leading journal lines were copied from it.
 * A fork's journal opens with records older than the session itself, which an
 * original never does; its parent is the earlier sibling whose journal shares
 * the longest run of leading lines (a fork of a fork shares them with both).
 */
function forkOrigin(
  sessionDir: string,
  lines: string[],
  createdMs: number,
  firstTs: number,
): { parent: string; copied: number } | null {
  if (!opensBeforeCreated(createdMs, firstTs)) return null;
  const own = basename(sessionDir);
  const root = dirname(sessionDir);
  let siblings: string[];
  try {
    siblings = readdirSync(root).filter((n) => n < own && isPlainName(n));
  } catch {
    return null;
  }
  let best: { parent: string; copied: number } | null = null;
  for (const name of siblings) {
    const path = journalPath(join(root, name));
    if (!opensWith(path, lines[0]!)) continue;
    const theirs = readJsonl(path)?.lines ?? [];
    let n = 0;
    while (n < lines.length && n < theirs.length && theirs[n] === lines[n]) n++;
    if (!best || n >= best.copied) best = { parent: name, copied: n };
  }
  return best;
}

const isoOf = (ts: unknown): string => {
  const s = num(ts);
  return s > 0 ? new Date(s * 1000).toISOString() : '';
};

/**
 * Parse a session via its `log/journal.jsonl`, or null when the journal is
 * unreadable. `forks` looks for the parent of a fork — only the index needs
 * the dedup keys it yields.
 */
export function parseFreehandSession(
  path: string,
  opts: { resolveImages?: boolean; forks?: boolean } = {},
): FreehandSession | null {
  const parsed = readJsonl(path);
  if (!parsed) return null;
  const journal = parsed.records;
  const sessionDir = sessionDirOf(path);
  let info: Record<string, unknown> = {};
  try {
    info = rec(JSON.parse(readText(join(sessionDir, 'session.json'))));
  } catch {
    /* missing/corrupt session.json — the dir name still identifies it */
  }
  const sessionId = basename(sessionDir);
  const fork = opts.forks
    ? forkOrigin(sessionDir, parsed.lines, Date.parse(str(info.created)), num(journal[0]?.ts))
    : null;
  const copiedLines = fork?.copied ?? 0;
  const messageIds = new Map<string, string>();
  const copiedUuids = new Set<string>();
  let copied = false;
  const cwd = str(info.cwd) || str(info.project);
  const images = storedImages(sessionDir);
  let imageCursor = 0;

  const events: FreehandEvent[] = [];
  const usageOnly: FreehandSession['usageOnly'] = [];
  let seq = 0;
  let calls = 0;
  let prevUuid: string | null = null;
  let lastTs = isoOf(journal[0]?.ts) || (Date.parse(str(info.created)) ? new Date(str(info.created)).toISOString() : '');
  // Zero-padded so uuids sort in append order (the context-size tie-break).
  const nextUuid = (): string => {
    const uuid = `${sessionId}-${String(seq++).padStart(6, '0')}`;
    if (copied) copiedUuids.add(uuid);
    return uuid;
  };
  const envelope = (ts: string) => ({ parentUuid: prevUuid, sessionId, timestamp: ts, cwd, isSidechain: false });

  let thinking: ContentBlock[] = [];
  let step: AssistantEvent | null = null;
  let pending: { id: string; tool: string; command: string; block: ContentBlock; step: AssistantEvent } | null = null;
  let results: ContentBlock[] = [];
  let resultsTs = '';

  const pushUser = (content: ContentBlock[], ts: string): void => {
    const uuid = nextUuid();
    events.push({ uuid, ...envelope(ts), type: 'user', message: { role: 'user', content } } as UserEvent);
    prevUuid = uuid;
  };
  let resultsCopied = false;
  const flushResults = (): void => {
    if (results.length === 0) return;
    const now = copied;
    copied = resultsCopied;
    pushUser(results, resultsTs);
    copied = now;
    results = [];
  };
  /** Close the open step: its results follow it as one user row. */
  const closeStep = (): void => {
    flushResults();
    step = null;
  };
  const openStep = (ts: string, model: string, usage?: MessageUsage): AssistantEvent => {
    flushResults();
    const uuid = nextUuid();
    const event = {
      uuid,
      ...envelope(ts),
      type: 'assistant',
      message: { role: 'assistant', model, content: thinking, ...(usage ? { usage } : {}) },
    } as AssistantEvent;
    thinking = [];
    events.push(event);
    prevUuid = uuid;
    step = event;
    return event;
  };
  const contentOf = (e: AssistantEvent): ContentBlock[] => e.message.content as ContentBlock[];
  let lastModel = '';
  let lastReply = '';
  const currentStep = (ts: string): AssistantEvent => step ?? openStep(ts, lastModel);
  const resolvePending = (block: ContentBlock | ContentBlock[], ts: string): void => {
    results.push(...(Array.isArray(block) ? block : [block]));
    resultsTs = ts;
    resultsCopied = copied;
    pending = null;
  };
  /**
   * The step a reply belongs to. Text follows its `model_call` and precedes
   * the call's tools, so a reply arriving after the step already has text or a
   * tool call — the partial reply the UI keeps when the person interrupts,
   * which has no `model_call` of its own — opens a usage-less step.
   */
  const replyStep = (ts: string): AssistantEvent => {
    if (step && contentOf(step).some((b) => b.type === 'text' || b.type === 'tool_use')) closeStep();
    return currentStep(ts);
  };
  const compaction = (ts: string, trigger: string, preTokens: number, postTokens: number): void => {
    closeStep();
    events.push({
      // Not advancing prevUuid: the boundary sits beside the conversation.
      uuid: nextUuid(),
      ...envelope(ts),
      type: 'system',
      subtype: 'compact_boundary',
      compactMetadata: {
        trigger,
        ...(preTokens > 0 ? { preTokens } : {}),
        ...(postTokens > 0 ? { postTokens } : {}),
      },
    } as SystemEvent);
  };

  // A headless run's task lives in task.md, never in the journal.
  const task = userText(readText(join(sessionDir, 'task.md')));
  const firstKind = str(journal.find((r) => str(r.kind) === 'user' || str(r.kind) === 'model_call')?.kind);
  if (task && firstKind !== 'user') pushUser([{ type: 'text', text: task }], lastTs);

  for (const [i, r] of journal.entries()) {
    copied = i < copiedLines;
    const kind = str(r.kind);
    const ts = isoOf(r.ts) || lastTs;
    lastTs = ts;
    // A call left without a result when the conversation moves on was refused
    // (invalid arguments, unknown tool) or cancelled; it gets no result block.
    if (pending && (kind === 'user' || kind === 'assistant' || kind === 'model_call')) pending = null;

    switch (kind) {
      case 'user': {
        closeStep();
        const content: ContentBlock[] = [];
        const text = r.context_only === true ? str(r.text).trim() : userText(str(r.text));
        if (text) content.push({ type: 'text', text });
        for (let n = num(r.images); n > 0 && imageCursor < images.length; n--) {
          const file = images[imageCursor++]!;
          if (!opts.resolveImages) continue;
          const img = resolveImageWithin(join(sessionDir, 'images'), join(sessionDir, 'images', file));
          if (img) content.push(img);
        }
        if (content.length > 0) pushUser(content, ts);
        break;
      }
      case 'reasoning': {
        const text = str(r.text);
        if (text) thinking.push({ type: 'thinking', thinking: text });
        break;
      }
      case 'model_call': {
        lastModel = str(r.model) || str(r.request_model) || lastModel;
        // Without both keys a row could collide with another session's; it then
        // stays NULL, which the election always counts.
        const messageId = num(r.ts) && num(r.request) ? `freehand:${num(r.ts)}:${num(r.request)}` : undefined;
        if (r.purpose === 'compaction') {
          // The summary request: billed, but not the conversation's prompt.
          usageOnly.push({ uuid: nextUuid(), ts, model: lastModel, usage: splitUsage(r), messageId });
          break;
        }
        closeStep();
        const opened = openStep(ts, lastModel, splitUsage(r));
        if (messageId) messageIds.set(opened.uuid, messageId);
        break;
      }
      case 'assistant': {
        const text = str(r.text);
        if (text) contentOf(replyStep(ts)).push({ type: 'text', text });
        if (text.trim()) lastReply = text.trim();
        break;
      }
      case 'tool_call': {
        const tool = str(r.tool);
        const rawArgs = str(r.args);
        if (tool === 'finish') {
          // Older sessions ended a task with a `finish` tool call.
          let summary = '';
          try {
            summary = str(rec(JSON.parse(rawArgs)).summary);
          } catch {
            /* unparseable — nothing to show */
          }
          if (summary) contentOf(currentStep(ts)).push({ type: 'text', text: summary });
          break;
        }
        const id = `${sessionId}-call-${calls++}`;
        const block = toolUseBlock(id, tool, rawArgs);
        const owner = currentStep(ts);
        contentOf(owner).push(block);
        const command = block.type === 'tool_use' ? str(rec(block.input).command) : '';
        pending = { id, tool, command, block, step: owner };
        break;
      }
      case 'tool_result': {
        if (!pending || pending.tool !== str(r.tool)) break;
        if (pending.tool === 'apply_patch') {
          resolvePending(patchResult(pending, r), ts);
          break;
        }
        const killed = r.killed === true;
        const exitCode = num(r.exit_code);
        const output = bashOutput(sessionDir, str(r.output), pending.command);
        const status = killed ? '[killed after timeout]' : `[exit ${exitCode}, ${num(r.duration_s).toFixed(1)}s]`;
        resolvePending(
          {
            type: 'tool_result',
            tool_use_id: pending.id,
            content: `${output.trim() ? `${output.replace(/\n+$/, '')}\n` : ''}${status}`,
            ...(killed || exitCode !== 0 ? { is_error: true } : {}),
          },
          ts,
        );
        break;
      }
      case 'tool_error': {
        if (!pending || pending.tool !== str(r.tool)) break;
        resolvePending({ type: 'tool_result', tool_use_id: pending.id, content: str(r.error), is_error: true }, ts);
        break;
      }
      case 'interrupt': {
        if (pending) {
          resolvePending(
            { type: 'tool_result', tool_use_id: pending.id, content: '[interrupted by the user before this finished]' },
            ts,
          );
        }
        if (thinking.length > 0) openStep(ts, lastModel); // reasoning of a call the interrupt cut off
        closeStep();
        // The marker Claude Code stores, so the shared interrupt count and live state read it.
        pushUser([{ type: 'text', text: '[Request interrupted by user]' }], ts);
        break;
      }
      case 'finish':
      case 'turn_end': {
        // How a run ended. A completed run's summary repeats its last reply
        // (cut at 2000 characters); a stop or an error says why, so it shows.
        const summary = str(r.summary).trim();
        if (summary && !lastReply.startsWith(summary)) {
          contentOf(replyStep(ts)).push({ type: 'text', text: summary });
        }
        break;
      }
      case 'compaction':
        compaction(ts, 'auto', num(r.tokens_before), num(r.estimated_tokens_after));
        break;
      case 'transcript_edit': {
        // Only the person's own edit (/context, between turns) that shrank the
        // context. The model trims its context mid-turn routinely, as its
        // prompt tells it to; counting those would inflate the figure.
        const before = num(r.tokens_before);
        const after = num(r.tokens_after_est);
        if (r.when === 'between turns' && before > 0 && after > 0 && after < before) {
          compaction(ts, 'manual', before, after);
        }
        break;
      }
      default:
        break; // bookkeeping kinds (progress_reminder, api_switch, …) — skip
    }
  }
  flushResults();
  if (thinking.length > 0) openStep(lastTs, lastModel); // reasoning of a call that never completed

  return {
    sessionId,
    cwd,
    title: str(info.title),
    events,
    usageOnly,
    messageIds,
    forkedFrom: fork?.parent ?? null,
    copiedUuids,
  };
}

/** Flatten a parsed session into canonical index rows for one file. */
export function toCanonicalRows(session: FreehandSession, filePath: string): CanonicalRow[] {
  const base = { file_path: filePath, session_id: session.sessionId, cwd: session.cwd, is_sidechain: false };
  const dedup = (uuid: string, messageId?: string) => ({
    message_id: messageId ?? null,
    forked_from_session_id: session.copiedUuids.has(uuid) ? session.forkedFrom : null,
  });
  const zero = {
    git_branch: null,
    cache_write_1h_tokens: 0,
    service_tier: null,
    speed: null,
    skill_names: '',
    subagent_names: '',
  };
  const rows: CanonicalRow[] = session.events.map((e) => {
    if (e.type === 'system') {
      const meta = e.compactMetadata ?? {};
      return compactionRow(
        { ...base, uuid: e.uuid, parent_uuid: e.parentUuid, ts: e.timestamp },
        {
          ...(meta.trigger ? { trigger: meta.trigger } : {}),
          ...(meta.preTokens ? { preTokens: meta.preTokens } : {}),
          ...(meta.postTokens ? { postTokens: meta.postTokens } : {}),
        },
      );
    }
    const msg = e.message;
    const content = Array.isArray(msg.content) ? (msg.content as ContentBlock[]) : [];
    const usage = (msg as { usage?: MessageUsage }).usage;
    return {
      ...base,
      ...zero,
      ...dedup(e.uuid, session.messageIds.get(e.uuid)),
      uuid: e.uuid,
      parent_uuid: e.parentUuid,
      role: msg.role,
      type: e.type,
      ts: e.timestamp,
      model: (msg as { model?: string }).model || null,
      input_tokens: num(usage?.input_tokens),
      output_tokens: num(usage?.output_tokens),
      cache_read_tokens: num(usage?.cache_read_input_tokens),
      cache_write_tokens: num(usage?.cache_creation_input_tokens),
      tool_use_count: content.filter((b) => b.type === 'tool_use').length,
      tool_names: toolNamesCsv(content),
      nested_tool_names: nestedToolNamesCsv(content, freehandMcpCalls),
      tool_error_count: toolErrorCount(content),
      tool_error_text: toolErrorText(content),
      skill_names: skillNamesCsv(content),
      subagent_names: subagentNamesCsv(content),
      text_content: content
        .map((b) => (b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : ''))
        .filter(Boolean)
        .join(' '),
      title: session.title,
    };
  });
  for (const u of session.usageOnly) {
    rows.push({
      ...base,
      ...zero,
      ...dedup(u.uuid, u.messageId),
      uuid: u.uuid,
      parent_uuid: null,
      role: 'assistant',
      type: 'assistant',
      ts: u.ts,
      model: u.model || null,
      input_tokens: num(u.usage.input_tokens),
      output_tokens: num(u.usage.output_tokens),
      cache_read_tokens: num(u.usage.cache_read_input_tokens),
      cache_write_tokens: num(u.usage.cache_creation_input_tokens),
      // A summary request, not a turn: billed, but never shown, and kept out
      // of main-thread reads such as the context size.
      is_sidechain: true,
      usage_only: true,
      tool_use_count: 0,
      tool_names: '',
      tool_error_count: 0,
      tool_error_text: null,
      text_content: '',
    });
  }
  return rows;
}
