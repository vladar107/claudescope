import type {
  AssistantEvent,
  ContentBlock,
  MessageUsage,
  ToolResultBlock,
  ToolUseBlock,
  UserEvent,
} from '@claudescope/shared';
import type { OpencodeRawSession } from './db.js';
import { toolNamesCsv } from '../tool-names.js';
import { skillNamesCsv } from '../skill-names.js';
import { subagentNamesCsv } from '../subagent-names.js';
import { toolErrorCount, toolErrorText } from '../tool-errors.js';
import type { CanonicalRow } from '../canonical.js';
import { num, str } from '../json.js';

function parseJson(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function isoFromMs(ms: unknown): string {
  const n = num(ms);
  return n > 0 ? new Date(n).toISOString() : '';
}

interface Hunk {
  oldText: string;
  newText: string;
}

function parseHunks(patch: string): Hunk[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  const hunks: Hunk[] = [];
  let cur: { old: string[]; neu: string[] } | null = null;
  const flush = (): void => {
    if (cur) hunks.push({ oldText: cur.old.join('\n'), newText: cur.neu.join('\n') });
  };
  for (const line of lines) {
    if (line.startsWith('@@')) {
      flush();
      cur = { old: [], neu: [] };
      continue;
    }
    if (!cur) continue;
    const tag = line[0];
    const body = line.slice(1);
    if (tag === ' ') {
      cur.old.push(body);
      cur.neu.push(body);
    } else if (tag === '-') {
      cur.old.push(body);
    } else if (tag === '+') {
      cur.neu.push(body);
    }
  }
  flush();
  return hunks;
}

function unwrapReadOutput(output: string): string {
  const m = output.match(/<content>\n?([\s\S]*?)\n?<\/content>/);
  return m?.[1] ?? output;
}

function fileStatus(file: Record<string, unknown>): string {
  const type = str(file.type);
  const verb = type === 'add' ? 'Created' : type === 'delete' ? 'Deleted' : 'Updated';
  return `${verb} ${str(file.relativePath) || str(file.filePath)}`;
}

function fileToToolUse(file: Record<string, unknown>, id: string): ToolUseBlock {
  const file_path = str(file.filePath) || str(file.relativePath);
  const hunks = parseHunks(str(file.patch));
  const type = str(file.type);
  if (type === 'add') {
    const content = hunks
      .map((h) => h.newText)
      .filter((t) => t.length > 0)
      .join('\n');
    return { type: 'tool_use', id, name: 'Write', input: { file_path, content } };
  }
  if (type === 'delete') {
    const old = hunks
      .map((h) => h.oldText)
      .filter((t) => t.length > 0)
      .join('\n');
    return { type: 'tool_use', id, name: 'Edit', input: { file_path, old_string: old, new_string: '' } };
  }
  const edits = hunks.map((h) => ({ old_string: h.oldText, new_string: h.newText }));
  return { type: 'tool_use', id, name: 'MultiEdit', input: { file_path, edits } };
}

interface ToolBlocks {
  uses: ContentBlock[];
  results: ToolResultBlock[];
}

function taskAgentType(input: Record<string, unknown>): string {
  return str(input.agent) || str(input.subagent_type);
}

function toolPartBlocks(data: Record<string, unknown>): ToolBlocks {
  const tool = str(data.tool);
  const callID = str(data.callID);
  const state = (data.state ?? {}) as Record<string, unknown>;
  const input = (state.input ?? {}) as Record<string, unknown>;
  const output = str(state.output);
  const status = str(state.status);
  const isError = status === 'error' || state.error != null;
  const terminal = status === 'completed' || status === 'error';
  const result = (id: string, content: string): ToolResultBlock => ({
    type: 'tool_result',
    tool_use_id: id,
    content,
    ...(isError ? { is_error: true } : {}),
  });

  if (tool === 'apply_patch' && !terminal) {
    return { uses: [{ type: 'tool_use', id: callID, name: 'apply_patch', input }], results: [] };
  }

  if (tool === 'apply_patch') {
    const metadata = (state.metadata ?? {}) as Record<string, unknown>;
    const files = Array.isArray(metadata.files) ? (metadata.files as Record<string, unknown>[]) : [];
    if (files.length > 0) {
      const uses: ContentBlock[] = [];
      const results: ToolResultBlock[] = [];
      files.forEach((f, i) => {
        const id = files.length === 1 ? callID : `${callID}#${i}`;
        uses.push(fileToToolUse(f, id));
        results.push(result(id, fileStatus(f)));
      });
      return { uses, results };
    }
    return {
      uses: [{ type: 'tool_use', id: callID, name: 'apply_patch', input }],
      results: [result(callID, output || str(state.error) || 'patch failed')],
    };
  }

  let use: ToolUseBlock;
  if (tool === 'read') {
    use = {
      type: 'tool_use',
      id: callID,
      name: 'Read',
      input: { file_path: str(input.filePath), offset: input.offset, limit: input.limit },
    };
  } else if (tool === 'bash') {
    use = {
      type: 'tool_use',
      id: callID,
      name: 'Bash',
      input: { command: str(input.command), timeout: input.timeout, description: str(input.description) },
    };
  } else if (tool === 'task') {
    use = {
      type: 'tool_use',
      id: callID,
      name: 'Task',
      input: {
        description: str(input.description),
        subagent_type: taskAgentType(input),
        prompt: str(input.prompt),
      },
    };
  } else if (tool === 'skill') {
    const { name, ...rest } = input as { name?: unknown };
    use = { type: 'tool_use', id: callID, name: 'Skill', input: { skill: str(name), ...rest } };
  } else {
    use = { type: 'tool_use', id: callID, name: tool, input };
  }
  const body = tool === 'read' ? unwrapReadOutput(output) : output;
  return {
    uses: [use],
    results: terminal ? [result(callID, body || str(state.error))] : [],
  };
}

function imageBlock(data: Record<string, unknown>): ContentBlock | null {
  const url = str(data.url);
  if (!str(data.mime).startsWith('image/') || !url) return null;
  return { type: 'image', source: { type: 'url', url } };
}

function toUsage(tokens: unknown): MessageUsage {
  const t = (tokens ?? {}) as Record<string, unknown>;
  const cache = (t.cache ?? {}) as Record<string, unknown>;
  return {
    input_tokens: num(t.input),
    output_tokens: num(t.output) + num(t.reasoning),
    cache_read_input_tokens: num(cache.read),
    cache_creation_input_tokens: num(cache.write),
  };
}

export function buildEvents(session: OpencodeRawSession): (UserEvent | AssistantEvent)[] {
  const events: (UserEvent | AssistantEvent)[] = [];
  const cwd = session.directory;
  const sessionId = session.rootId;
  const isSidechain = session.rootId !== session.id;
  let seq = 0;
  let prevUuid: string | null = null;
  const nextUuid = (): string => `${session.id}-${seq++}`;

  for (const m of session.messages) {
    const data = parseJson(m.data);
    const role = str(data.role);
    const ts = isoFromMs((data.time as Record<string, unknown> | undefined)?.created);
    const parts = (session.partsByMessage.get(m.id) ?? []).map(parseJson);

    if (role === 'assistant') {
      const blocks: ContentBlock[] = [];
      const toolResults: ToolResultBlock[] = [];
      for (const p of parts) {
        switch (str(p.type)) {
          case 'text':
            if (str(p.text)) blocks.push({ type: 'text', text: str(p.text) });
            break;
          case 'reasoning':
            blocks.push({ type: 'thinking', thinking: str(p.text) });
            break;
          case 'file': {
            const img = imageBlock(p);
            if (img) blocks.push(img);
            break;
          }
          case 'tool': {
            const { uses, results } = toolPartBlocks(p);
            blocks.push(...uses);
            toolResults.push(...results);
            break;
          }
          default:
            break;
        }
      }
      const model =
        str(data.modelID) || str((data.model as Record<string, unknown> | undefined)?.modelID);
      const provider =
        str(data.providerID) || str((data.model as Record<string, unknown> | undefined)?.providerID);
      const uuid = nextUuid();
      const parentUuid = prevUuid;
      prevUuid = uuid;
      events.push({
        uuid,
        parentUuid,
        sessionId,
        timestamp: ts,
        cwd,
        isSidechain,
        type: 'assistant',
        message: { role: 'assistant', model, provider: provider || undefined, content: blocks, usage: toUsage(data.tokens) },
      } as AssistantEvent);
      if (toolResults.length > 0) {
        const ruid = nextUuid();
        const rparent = prevUuid;
        prevUuid = ruid;
        events.push({
          uuid: ruid,
          parentUuid: rparent,
          sessionId: session.id,
          timestamp: ts,
          cwd,
          isSidechain: false,
          type: 'user',
          message: { role: 'user', content: toolResults },
        } as UserEvent);
      }
    } else {
      const blocks: ContentBlock[] = [];
      for (const p of parts) {
        if (str(p.type) === 'text') {
          if (str(p.text)) blocks.push({ type: 'text', text: str(p.text) });
        } else if (str(p.type) === 'file') {
          const img = imageBlock(p);
          if (img) blocks.push(img);
        }
      }
      const uuid = nextUuid();
      const parentUuid = prevUuid;
      prevUuid = uuid;
      events.push({
        uuid,
        parentUuid,
        sessionId,
        timestamp: ts,
        cwd,
        isSidechain,
        type: 'user',
        message: { role: 'user', content: blocks },
      } as UserEvent);
    }
  }

  return events;
}

export function taskSpawns(
  session: OpencodeRawSession,
): Map<string, { agentType: string; description: string }> {
  const map = new Map<string, { agentType: string; description: string }>();
  for (const m of session.messages) {
    for (const raw of session.partsByMessage.get(m.id) ?? []) {
      const p = parseJson(raw);
      if (str(p.type) !== 'tool' || str(p.tool) !== 'task') continue;
      const state = (p.state ?? {}) as Record<string, unknown>;
      const input = (state.input ?? {}) as Record<string, unknown>;
      const metadata = (state.metadata ?? {}) as Record<string, unknown>;
      const childId = str(metadata.sessionId);
      if (childId) {
        map.set(childId, {
          agentType: taskAgentType(input),
          description: str(input.description),
        });
      }
    }
  }
  return map;
}

export function toCanonicalRows(session: OpencodeRawSession, filePath: string): CanonicalRow[] {
  const isSidechain = session.rootId !== session.id;
  return buildEvents(session).map((e) => {
    const msg = e.message;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const usage = (msg as { usage?: MessageUsage }).usage;
    const text = content
      .map((b) => (b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : ''))
      .filter(Boolean)
      .join(' ');
    return {
      file_path: filePath,
      session_id: session.rootId,
      uuid: e.uuid,
      parent_uuid: e.parentUuid,
      role: msg.role,
      type: e.type,
      ts: e.timestamp,
      cwd: session.directory,
      git_branch: null,
      model: (msg as { model?: string }).model ?? null,
      provider: (msg as { provider?: string }).provider ?? null,
      input_tokens: num(usage?.input_tokens),
      output_tokens: num(usage?.output_tokens),
      cache_read_tokens: num(usage?.cache_read_input_tokens),
      cache_write_tokens: num(usage?.cache_creation_input_tokens),
      cache_write_1h_tokens: 0,
      service_tier: null,
      speed: null,
      is_sidechain: isSidechain,
      tool_use_count: content.filter((b) => b.type === 'tool_use').length,
      tool_names: toolNamesCsv(content),
      tool_error_count: toolErrorCount(content),
      tool_error_text: toolErrorText(content),
      skill_names: skillNamesCsv(content),
      subagent_names: subagentNamesCsv(content),
      text_content: text,
      title: isSidechain ? '' : session.title,
    };
  });
}
