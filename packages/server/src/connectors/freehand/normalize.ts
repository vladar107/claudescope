import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import type {
  AssistantEvent,
  ContentBlock,
  MessageUsage,
  SystemEvent,
  UserEvent,
} from '@claudescope/shared';
import { keptRootPath } from '../../kept-paths.js';
import { freehandSessionsDir } from '../../settings.js';
import { compactionRow, messageRow, usageOnlyRow, type CanonicalRow } from '../canonical.js';
import { num, rec, str } from '../json.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { resolveImageWithin } from '../safe-image.js';
import { isAbsent, isUnreadable, listDir } from '../source-files.js';
import { mcpToolName, nestedToolNamesCsv } from '../tool-names.js';
import { parseApplyPatch, patchFileStatus, patchFileToolUse } from '../v4a-patch.js';

type FreehandEvent = UserEvent | AssistantEvent | SystemEvent;

export interface FreehandSession {
  sessionId: string;
  cwd: string;
  title: string;
  events: FreehandEvent[];
  usageOnly: { uuid: string; ts: string; model: string; usage: MessageUsage; messageId?: string }[];
  messageIds: Map<string, string>;
  forkedFrom: string | null;
  copiedUuids: Set<string>;
  /** Tool output files that are there but could not be read, so that their text is missing. */
  unreadOutputs: string[];
}

export const MAX_TOOL_OUTPUT_CHARS = 40_000;
// For the secret scan, which must not miss what the page leaves out.
const MAX_SCANNED_OUTPUT_CHARS = 16_000_000;

export const journalPath = (sessionDir: string): string => join(sessionDir, 'log', 'journal.jsonl');
export const sessionDirOf = (path: string): string => dirname(dirname(path));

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
    } catch {}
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

export function userText(text: string): string {
  if (!text.startsWith('<context>')) return text.trim();
  const end = text.indexOf('</context>');
  return end < 0 ? '' : text.slice(end + '</context>'.length).trim();
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  const omitted = text.length - 2 * half;
  return `${text.slice(0, half)}\n…[${omitted} characters omitted]…\n${text.slice(-half)}`;
}

const cache = ndjsonCache('freehand');

const PLAIN_NAME = /^[\w.-]+$/;
const isPlainName = (name: string): boolean => PLAIN_NAME.test(name) && name !== '.' && name !== '..';

/** Null when the file is there but could not be read. */
function readWithin(root: string, path: string, maxBytes: number): string | null {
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
    if (size <= maxBytes) return read(0, size);
    const half = maxBytes / 2;
    return `${read(0, half)}\n…[${size - 2 * half} bytes omitted]…\n${read(size - half, half)}`;
  } catch (err) {
    return isAbsent(err) ? '' : null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function bashOutput(
  sessionDir: string,
  outputRef: string,
  command: string,
  maxChars: number,
  unread: string[],
): string {
  const name = basename(outputRef);
  if (!isPlainName(name)) return '';
  const root = dirname(sessionDir);
  const recorded = basename(dirname(dirname(dirname(outputRef))));
  const dir = isPlainName(recorded) ? join(root, recorded) : sessionDir;
  let path = join(dir, 'log', 'outputs', name);
  let text = readWithin(root, path, 4 * maxChars);
  for (const other of dir === sessionDir ? [] : rootsAround(root)) {
    if (text !== '' || other === root) continue;
    path = join(other, recorded, 'log', 'outputs', name);
    text = readWithin(other, path, 4 * maxChars);
  }
  if (text === null) {
    unread.push(path);
    return '';
  }
  const prefix = `$ ${command}\n`;
  return truncateMiddle(text.startsWith(prefix) ? text.slice(prefix.length) : text, maxChars);
}

function storedImages(sessionDir: string): string[] {
  try {
    return readdirSync(join(sessionDir, 'images')).sort();
  } catch {
    return [];
  }
}

// FreeHand includes cache reads and writes in its input total.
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

const MCP_CALL_RE =
  /(?<![\w.-])freehand\s+mcp\s+call\s+(?:--timeout(?:=|\s+)\S+\s+)?(['"]?)([A-Za-z0-9][\w.-]*)\1\s+(?:--timeout(?:=|\s+)\S+\s+)?(['"]?)([^\s'"`;&|()]+)\3/g;

function freehandMcpCalls(block: ContentBlock): string[] | undefined {
  if (block.type !== 'tool_use' || block.name !== 'Bash') return undefined;
  const command = str(rec(block.input).command);
  if (!command.includes('mcp')) return undefined;
  return [...command.matchAll(MCP_CALL_RE)].map((m) => mcpToolName(m[2]!, m[4]!));
}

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

/** The source folder and the kept one, if `root` is one of them: a fork and its parent need not be in the same. */
function rootsAround(root: string): string[] {
  const both = [freehandSessionsDir(), keptRootPath('freehand', 'sessions')];
  return both.includes(root) ? both : [root];
}

/** The directories of other sessions by name. */
function siblingDirs(root: string, matches: (name: string) => boolean): Map<string, string> {
  const dirs = new Map<string, string>();
  for (const from of rootsAround(root)) {
    for (const { name } of listDir(from)) {
      if (!matches(name)) continue;
      const dir = join(from, name);
      // FreeHand can leave the folder of a session whose journal it has deleted.
      if (!dirs.has(name) || !existsSync(journalPath(dirs.get(name)!))) dirs.set(name, dir);
    }
  }
  return dirs;
}

const forkHeads = new Map<string, string | null>();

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
    return [...siblingDirs(root, (n) => n < own && isPlainName(n)).values()].filter((dir) =>
      opensWith(journalPath(dir), line),
    ).length;
  } catch {
    return 0;
  }
}

function forkOrigin(
  sessionDir: string,
  lines: string[],
  createdMs: number,
  firstTs: number,
): { parent: string; copied: number } | null {
  if (!opensBeforeCreated(createdMs, firstTs)) return null;
  const own = basename(sessionDir);
  const root = dirname(sessionDir);
  // The copied records are older than the fork, so they are known without the parent once that is.
  const parent = cache.lastForkedFrom(journalPath(sessionDir));
  if (parent && isUnreadable(journalPath(join(root, parent)))) {
    const end = lines.findIndex((line) => {
      const ts = num(rec(JSON.parse(line)).ts);
      return ts > 0 && !opensBeforeCreated(createdMs, ts);
    });
    return { parent, copied: end < 0 ? lines.length : end };
  }
  let siblings: [string, string][];
  try {
    siblings = [...siblingDirs(root, (n) => n < own && isPlainName(n))].sort(([a], [b]) => (a < b ? -1 : 1));
  } catch {
    return null;
  }
  let best: { parent: string; copied: number } | null = null;
  for (const [name, dir] of siblings) {
    const path = journalPath(dir);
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

export function parseFreehandSession(
  path: string,
  opts: { resolveImages?: boolean; forks?: boolean; fullOutput?: boolean } = {},
): FreehandSession | null {
  const parsed = readJsonl(path);
  if (!parsed) return null;
  const journal = parsed.records;
  const sessionDir = sessionDirOf(path);
  let info: Record<string, unknown> = {};
  try {
    info = rec(JSON.parse(readText(join(sessionDir, 'session.json'))));
  } catch {}
  const sessionId = basename(sessionDir);
  const fork = opts.forks
    ? forkOrigin(sessionDir, parsed.lines, Date.parse(str(info.created)), num(journal[0]?.ts))
    : null;
  const copiedLines = fork?.copied ?? 0;
  const messageIds = new Map<string, string>();
  const copiedUuids = new Set<string>();
  const unreadOutputs: string[] = [];
  let copied = false;
  const cwd = str(info.cwd) || str(info.project);
  const images = storedImages(sessionDir);
  let imageCursor = 0;
  const maxOutputChars = opts.fullOutput ? MAX_SCANNED_OUTPUT_CHARS : MAX_TOOL_OUTPUT_CHARS;

  const events: FreehandEvent[] = [];
  const usageOnly: FreehandSession['usageOnly'] = [];
  let seq = 0;
  let calls = 0;
  let prevUuid: string | null = null;
  let lastTs = isoOf(journal[0]?.ts) || (Date.parse(str(info.created)) ? new Date(str(info.created)).toISOString() : '');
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
  const replyStep = (ts: string): AssistantEvent => {
    if (step && contentOf(step).some((b) => b.type === 'text' || b.type === 'tool_use')) closeStep();
    return currentStep(ts);
  };
  const compaction = (ts: string, trigger: string, preTokens: number, postTokens: number): void => {
    closeStep();
    events.push({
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

  const task = userText(readText(join(sessionDir, 'task.md')));
  const firstKind = str(journal.find((r) => str(r.kind) === 'user' || str(r.kind) === 'model_call')?.kind);
  if (task && firstKind !== 'user') pushUser([{ type: 'text', text: task }], lastTs);

  for (const [i, r] of journal.entries()) {
    copied = i < copiedLines;
    const kind = str(r.kind);
    const ts = isoOf(r.ts) || lastTs;
    lastTs = ts;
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
        const messageId = num(r.ts) && num(r.request) ? `freehand:${num(r.ts)}:${num(r.request)}` : undefined;
        if (r.purpose === 'compaction') {
          // Summary calls cost tokens but do not replace the conversation's context.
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
          let summary = '';
          try {
            summary = str(rec(JSON.parse(rawArgs)).summary);
          } catch {}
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
        const output = bashOutput(sessionDir, str(r.output), pending.command, maxOutputChars, unreadOutputs);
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
        if (thinking.length > 0) openStep(ts, lastModel);
        closeStep();
        pushUser([{ type: 'text', text: '[Request interrupted by user]' }], ts);
        break;
      }
      case 'finish':
      case 'turn_end': {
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
        const before = num(r.tokens_before);
        const after = num(r.tokens_after_est);
        if (r.when === 'between turns' && before > 0 && after > 0 && after < before) {
          compaction(ts, 'manual', before, after);
        }
        break;
      }
      default:
        break;
    }
  }
  flushResults();
  if (thinking.length > 0) openStep(lastTs, lastModel);

  return {
    sessionId,
    cwd,
    title: str(info.title),
    events,
    usageOnly,
    messageIds,
    forkedFrom: fork?.parent ?? null,
    copiedUuids,
    unreadOutputs,
  };
}

export function toCanonicalRows(session: FreehandSession, filePath: string): CanonicalRow[] {
  const identity = { file_path: filePath, session_id: session.sessionId, cwd: session.cwd, is_sidechain: false };
  const dedup = (uuid: string, messageId?: string) => ({
    message_id: messageId ?? null,
    forked_from_session_id: session.copiedUuids.has(uuid) ? session.forkedFrom : null,
  });
  const rows = session.events.map((e) => {
    if (e.type === 'system') {
      const { trigger, preTokens, postTokens } = e.compactMetadata ?? {};
      return compactionRow(e, identity, {
        trigger: trigger || undefined,
        preTokens: preTokens || undefined,
        postTokens: postTokens || undefined,
      });
    }
    const { content } = e.message;
    return messageRow(e, {
      ...identity,
      ...dedup(e.uuid, session.messageIds.get(e.uuid)),
      nested_tool_names: nestedToolNamesCsv(Array.isArray(content) ? content : [], freehandMcpCalls),
      title: session.title,
    });
  });
  for (const u of session.usageOnly) {
    rows.push(
      usageOnlyRow({
        ...identity,
        ...dedup(u.uuid, u.messageId),
        is_sidechain: true,
        uuid: u.uuid,
        ts: u.ts,
        model: u.model || null,
        input_tokens: num(u.usage.input_tokens),
        output_tokens: num(u.usage.output_tokens),
        cache_read_tokens: num(u.usage.cache_read_input_tokens),
        cache_write_tokens: num(u.usage.cache_creation_input_tokens),
        tool_error_count: 0,
      }),
    );
  }
  return rows;
}
