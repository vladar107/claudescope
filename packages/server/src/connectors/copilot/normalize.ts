/**
 * GitHub Copilot CLI session → canonical thread normalizer.
 *
 * Source layout: `~/.copilot/session-state/<uuid>/events.jsonl` — an event-sourced
 * stream (Junie/pi-shaped) where each line is
 * `{type, data, id, timestamp, parentId}`. The transcript is spread across record
 * types: `session.start` carries cwd/branch/repository, `session.model_change`
 * the model, `assistant.message` the text + tool calls (+ encrypted reasoning),
 * `tool.execution_complete` the tool results, `session.context_changed` a
 * context compaction (→ a synthetic `compact_boundary`), and `session.shutdown`
 * the ONLY token counts (session-level — there is no per-message usage). The sibling
 * `workspace.yaml` carries the session title; `files/<displayName>` holds persisted
 * attachments (screenshots) when saving is enabled.
 *
 * This parses one session into Claude-shaped `RawEvent[]` so the thread assembler
 * and the canonical index-row builder both reuse it (mirrors `pi`/`opencode`).
 *
 * Notable quirks:
 *  - **Tokens only in `session.shutdown`** → attached to the LAST assistant turn;
 *    `message.id` is never set, so the cost path counts the single token-bearing
 *    row exactly once. A session with no shutdown (crash/kill/running) has zero cost.
 *  - **Reasoning is encrypted** (`reasoningOpaque`) → empty `thinking` block carrying
 *    the opaque blob as `signature` (renders empty, like Codex).
 *  - **Screenshots**: the `events.jsonl` attachment path is a dead `$TMPDIR` copy, but
 *    when saving is enabled the bytes live at `files/<displayName>`. Resolved to a
 *    base64 `ImageBlock` ONLY in `loadSession` (`resolveImages`); the index keeps the
 *    inline `[📷 …]` marker that Copilot embeds in the message text.
 *  - **Files-changed**: an `edit`/`create`/`write` tool is mapped to a canonical
 *    `Edit`/`Write` block ONLY when it actually succeeded (a granted, successful
 *    `tool.execution_complete`); a denied/failed attempt passes through under its raw
 *    name so it shows in-thread but never reaches the Files-changed tab.
 *  - **Subagents are inline**: a `task` tool call spawns a subagent whose whole
 *    event stream runs INLINE in the parent's `events.jsonl` between
 *    `subagent.started`/`subagent.completed`, every inner event tagged with an
 *    event-level `agentId` (= the spawning `task` toolCallId). Tagged events are
 *    routed into per-agent buffers (never the main thread), the `task` call is
 *    canonicalized to a `Task` block, and each buffer becomes a `SubagentSource`
 *    nested at its spawn point — by that exact id, see `buildSubagentRuns`.
 *    A subagent that spawns a subagent makes the call from its own stream, so
 *    the inner run is segmented like any other and carries the outer agent as
 *    its `parentAgentId`. Whether Copilot tags the inner run's events with the
 *    inner or the outer `agentId` is UNVERIFIED — no real nested sample exists;
 *    the flat per-agent map assumes the inner one (anything else collapses the
 *    inner run into its parent's stream rather than mislabelling it).
 *
 * STRICTLY READ-ONLY with respect to ~/.copilot — files are only ever read.
 */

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
import { mcpToolName, toolNamesCsv } from '../tool-names.js';
import { skillNamesCsv } from '../skill-names.js';
import { subagentNamesCsv } from '../subagent-names.js';
import { toolErrorCount, toolErrorText } from '../tool-errors.js';
import { compactionRow, type CanonicalRow } from '../canonical.js';
import { num, rec, str } from '../json.js';

/**
 * One normalized thread event: a conversational turn, or the synthetic
 * `compact_boundary` marker a `session.context_changed` compaction becomes.
 * (`CopilotEvent` below is the raw on-disk line, not this.)
 */
/**
 * The result text a denied permission is projected to, one per refusal kind,
 * so the user's "no", a rule's and an automatic decision read apart; the
 * connector's `refusalKindSql` maps each back to its key. The Assisted
 * Permissions judge saves its denials as `denied-interactively-by-user` too:
 * only `decisionSource` tells them from a person's. A `denied-*` kind not
 * listed here projects to `Permission denied (<kind>).`
 */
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

export type CopilotThreadEvent = UserEvent | AssistantEvent | SystemEvent;

/** One inline subagent run, segmented out of the parent's event stream. */
export interface CopilotSubagent {
  /** The spawning `task` toolCallId — the `agentId` tag on the run's events. */
  agentId: string;
  /** Copilot agent name from `subagent.started` (e.g. `explore`); '' if lost. */
  agentType: string;
  /** The `task` call's `arguments.description` — same string the canonical
   *  `Task` block carries, so the run anchors to its spawn point. */
  description: string;
  /** agentId of the run whose stream carried the spawning `task` call, when a
   *  subagent spawned this one; absent when the main thread did. */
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
  /** `session.shutdown` timestamp, unless a conversational event follows it.
   *  Read by `loadSession` only — never projected into the indexed rows. */
  endedAt?: string;
}


/** Copilot stores token counts as `{tokenCount: N}` buckets. */
const tokenCount = (v: unknown): number => num(rec(v).tokenCount);

/**
 * `session.shutdown.data.tokenDetails` → canonical usage. The breakdown is
 * `input` (non-cached) + `cache_read` + `output`; `cache_write` is absent today
 * (0). Reasoning is already folded into `output` by Copilot (OpenAI semantics),
 * so we don't add `reasoningTokens` — that would double-count.
 */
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

/**
 * Map a Copilot tool request to a canonical `tool_use` block. File-mutating tools
 * (`edit`/`create`/`write`) only become canonical `Edit`/`Write` — which the
 * Files-changed extractor (`changeset.ts`) keys off — when the call actually
 * succeeded; otherwise they pass through under their raw name so a denied/failed
 * attempt is visible in-thread but doesn't count as a file change. Read-only tools
 * (`view`→`Read`, `bash`→`Bash`) map unconditionally. Unknown tools pass through.
 */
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
  // failed/denied edit, sql, ask_user, fetch_*, or any unknown tool → generic render
  return { type: 'tool_use', id, name, input: args };
}

/**
 * Resolve a persisted attachment (`files/<displayName>`) to a base64 `ImageBlock`.
 * The `events.jsonl` attachment `path` is a deleted `$TMPDIR` copy, so we resolve by
 * `displayName` (basename, then symlink-safe containment inside `files/` via the
 * shared resolver). Returns null for a non-image, or when the bytes weren't saved
 * (screenshot-saving off) — the inline `[📷 …]` marker in the message text already
 * conveys the attachment in that case.
 */
function resolveImage(sessionDir: string, displayName: string): ContentBlock | null {
  const name = basename(displayName);
  if (!name) return null;
  const filesDir = join(sessionDir, 'files');
  return resolveImageWithin(filesDir, join(filesDir, name));
}

/**
 * The `files/<name>` paths {@link resolveImage} may read for a session: every
 * image-named `file` attachment of a `user.message`, whether or not it exists.
 */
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

/** A `user.message` → canonical blocks: the literal text (which already carries the
 *  `[📷 name]` marker) plus any resolvable saved-image attachments. */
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
  /** Present on every event belonging to an inline subagent run (= the
   *  spawning `task` toolCallId); absent on main-thread events. */
  agentId?: string;
}

/** Per-thread turn buffer: the main transcript and each subagent run get their
 *  own event list, uuid chain, and running model. */
interface TurnStream {
  events: CopilotThreadEvent[];
  seq: number;
  prevUuid: string | null;
  uuidPrefix: string;
  sidechain: boolean;
  model: string;
}

/** Minimal `workspace.yaml` reader — only a few scalar keys are needed. */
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

/**
 * Parse a Copilot `events.jsonl` into a Claude-shaped session, or null if
 * unreadable. `resolveImages` (loadSession only) reads saved attachment bytes off
 * disk; the index path leaves it off to avoid reading images it never embeds.
 */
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
    } catch {
      /* tolerate a corrupt/partial trailing line */
    }
  }

  const sessionDir = dirname(path);
  const ws = readWorkspaceYaml(join(sessionDir, 'workspace.yaml'));
  let sessionId = basename(sessionDir) || path;
  let cwd = '';
  let branch: string | null = null;

  // Pass 1: session identity (session.start) + per-tool outcome (success/denied)
  // + subagent identities. Outcomes and subagent metadata are needed when
  // emitting a tool_use, which precedes both the tool.execution_complete and the
  // subagent.started in the stream — so collect them up front.
  const resultById = new Map<string, { content: string; isError: boolean }>();
  const deniedById = new Map<string, string>();
  const toolCallByRequest = new Map<string, string>();
  const agentMetaById = new Map<string, { agentType: string; model: string }>();
  const knownAgentIds = new Set<string>();
  // `task` toolRequest descriptions by toolCallId — the Task block and its
  // SubagentSource must carry the SAME string (the anchor buildSubagentRuns
  // matches on), so both sides read from this one map. The owner is the stream
  // the spawning message ran in ('' = main thread): a subagent that spawns a
  // subagent makes the call from inside its OWN stream, and the nested run
  // needs that pointer to resolve against the right spawn point.
  const taskDescById = new Map<string, string>();
  const taskOwnerById = new Map<string, string>();
  // MCP calls by toolCallId: `tool.execution_start` names the configured server
  // key (`mcpConfigServerName`; legacy events may put the display name in
  // `mcpServerName`). The request's own `mcpServerName` covers a call that
  // never started.
  const mcpServerById = new Map<string, string>();
  for (const ev of lines) {
    const d = rec(ev.data);
    if (str(ev.agentId)) knownAgentIds.add(str(ev.agentId));
    if (ev.type === 'assistant.message') {
      const reqs = Array.isArray(d.toolRequests) ? d.toolRequests : [];
      for (const r of reqs) {
        const tr = rec(r);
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
      const r = rec(d.result);
      resultById.set(str(d.toolCallId), { content: str(r.content), isError: d.success === false });
    } else if (ev.type === 'permission.requested') {
      const id = str(rec(d.permissionRequest).toolCallId);
      if (id && str(d.requestId)) toolCallByRequest.set(str(d.requestId), id);
    } else if (ev.type === 'permission.completed') {
      // `toolCallId` is optional here; the request names the call otherwise.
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
  // A denied call either ends with a failed tool.execution_complete or none at
  // all; the denial is why it failed, so its text is the result either way.
  for (const [id, text] of deniedById) {
    if (resultById.get(id)?.isError !== false) resultById.set(id, { content: text, isError: true });
  }
  if (!cwd && ws.cwd) cwd = ws.cwd;
  if (!branch && ws.branch) branch = ws.branch;
  const title = ws.name ?? '';
  const resolveImages = opts.resolveImages ?? false;

  // Pass 2: build the threaded events with a synthesized uuid/parent chain.
  // Events tagged with an `agentId` belong to an inline subagent run and are
  // routed into that agent's own stream (never the main thread); untagged
  // events build the main transcript.
  const main: TurnStream = {
    events: [],
    seq: 0,
    prevUuid: null,
    uuidPrefix: sessionId,
    sidechain: false,
    model: '',
  };
  const subStreams = new Map<string, TurnStream>(); // insertion-ordered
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

  /** A context compaction marker for the stream it appeared in. It carries no
   *  metadata or summary, and deliberately does NOT advance `prevUuid` — the
   *  next turn still chains to the previous one. */
  const pushCompaction = (s: TurnStream, ts: string): void => {
    s.events.push({
      uuid: `${s.uuidPrefix}-${s.seq++}`,
      parentUuid: s.prevUuid,
      ...envelope(ts, s.sidechain),
      type: 'system',
      subtype: 'compact_boundary',
    } as SystemEvent);
  };

  /** One `assistant.message` → an assistant turn (+ a tool-result user turn). */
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
      // A `task` call that actually ran a subagent → canonical `Task`: the spawn
      // point the nested run anchors to (buildSubagentRuns matches the run by
      // this description + subagent_type). A task with no trace of a run (never
      // started, no tagged events) passes through under its raw name.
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
    if (blocks.length === 0) return; // empty assistant scaffolding turn — skip
    const uuid = `${s.uuidPrefix}-${s.seq++}`;
    s.events.push({
      uuid,
      parentUuid: s.prevUuid,
      ...envelope(ts, s.sidechain),
      type: 'assistant',
      message: { role: 'assistant', model: s.model, content: blocks, usage: zeroUsage() },
    } as AssistantEvent);
    s.prevUuid = uuid;
    // Tool results ride a following synthetic user turn (assembler pairs by id).
    if (toolResults.length > 0) pushUser(s, ts, toolResults);
  };

  let shutdown: MessageUsage | null = null;
  let endedAt: string | undefined;
  for (const ev of lines) {
    const d = rec(ev.data);
    const ts = str(ev.timestamp);
    if (ev.type === 'subagent.started' || ev.type === 'subagent.completed') continue; // metadata (pass 1)
    const stream = str(ev.agentId) ? subStream(str(ev.agentId)) : main;
    if (endedAt && (ev.type === 'user.message' || ev.type === 'assistant.message')) endedAt = undefined;
    if (ev.type === 'session.model_change') {
      if (str(d.newModel)) stream.model = str(d.newModel);
    } else if (ev.type === 'user.message') {
      pushUser(stream, ts, userBlocks(d, sessionDir, resolveImages));
    } else if (ev.type === 'assistant.message') {
      assistantTurn(stream, d, ts);
    } else if (ev.type === 'session.context_changed') {
      // The ONLY compaction signal Copilot writes. Other reasons for a context
      // change are not compactions and stay skipped.
      if (str(d.reason) === 'compaction') pushCompaction(stream, ts);
    } else if (ev.type === 'session.shutdown') {
      shutdown = shutdownUsage(d);
      if (ts) endedAt = ts;
    }
    // session.start (pass 1), system.message, session.info, hook.*, tool.*,
    // permission.*, abort, and any unknown/new type are tolerated and skipped.
  }

  // Tokens exist only at session level → attach to the last MAIN assistant turn
  // (subagent turns carry no usage; Copilot reports no per-agent breakdown).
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
    if (s.events.length === 0) continue; // spawned but produced nothing — no run to show
    const owner = taskOwnerById.get(agentId) ?? '';
    subagents.push({
      agentId,
      agentType: agentMetaById.get(agentId)?.agentType ?? '',
      // '' when the spawning call is lost — renders detached, never mismatched.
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


/** Flatten a parsed session into canonical index rows for one file. Subagent
 *  events are included (same session, `is_sidechain` true) so their text is
 *  searchable under the session and `has_sidechain` flips on. */
export function toCanonicalRows(session: CopilotSession, filePath: string): CanonicalRow[] {
  const all = [...session.events, ...session.subagents.flatMap((s) => s.events)];
  return all.map((e) => {
    if (e.type === 'system') {
      // The synthetic compaction marker: a `compactions` cache row, not an event.
      return compactionRow({
        file_path: filePath,
        session_id: session.sessionId,
        uuid: e.uuid,
        parent_uuid: e.parentUuid,
        ts: e.timestamp,
        cwd: session.cwd,
        is_sidechain: e.isSidechain === true,
      });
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
      git_branch: session.branch,
      model: (msg as { model?: string }).model ?? null,
      input_tokens: num(usage?.input_tokens),
      output_tokens: num(usage?.output_tokens),
      cache_read_tokens: num(usage?.cache_read_input_tokens),
      cache_write_tokens: num(usage?.cache_creation_input_tokens),
      cache_write_1h_tokens: 0,
      service_tier: null,
      speed: null,
      is_sidechain: e.isSidechain === true,
      tool_use_count: content.filter((b) => b.type === 'tool_use').length,
      tool_names: toolNamesCsv(content),
      tool_error_count: toolErrorCount(content),
      tool_error_text: toolErrorText(content),
      skill_names: skillNamesCsv(content),
      subagent_names: subagentNamesCsv(content),
      text_content: text,
      title: session.title,
    };
  });
}
