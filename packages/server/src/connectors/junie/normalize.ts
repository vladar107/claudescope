import { readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type {
  AssistantEvent,
  ContentBlock,
  ImageBlock,
  MessageUsage,
  UserEvent,
} from '@claudescope/shared';
import { junieHome } from '../../settings.js';
import { resolveImageWithin } from '../safe-image.js';
import { toolNamesCsv } from '../tool-names.js';
import { skillNamesCsv } from '../skill-names.js';
import type { CanonicalRow } from '../canonical.js';
import { num, str } from '../json.js';

export interface JunieSession {
  sessionId: string;
  cwd: string;
  title: string;
  events: (UserEvent | AssistantEvent)[];
}

const UNKNOWN_CWD = '(unknown — Junie)';

interface JunieUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  [k: string]: number;
}
const zeroUsage = (): JunieUsage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

interface StepAgg {
  order: number;
  label?: string;
  command?: string;
  skill?: { name: string; path?: string };
  files?: unknown[];
  changes?: Record<string, unknown>[];
  details?: string;
  status?: string;
}

function imageBlockFromPath(path: string): ImageBlock | null {
  return resolveImageWithin(junieHome(), path);
}

function attachmentImages(customAttachments: unknown): ImageBlock[] {
  if (!Array.isArray(customAttachments)) return [];
  const out: ImageBlock[] = [];
  for (const a of customAttachments) {
    if (typeof a === 'string' && isAbsolute(a)) {
      const img = imageBlockFromPath(a);
      if (img) out.push(img);
    }
  }
  return out;
}

const IMAGE_MENTION_RE = /@((?:[A-Za-z]:[\\/]|\/)\S+?\.(?:png|jpe?g|gif|webp))\b/gi;

function extractPromptImages(prompt: string): { text: string; images: ImageBlock[] } {
  const images: ImageBlock[] = [];
  const text = prompt.replace(IMAGE_MENTION_RE, (_match, path: string) => {
    const name = path.split(/[/\\]/).pop() || 'image';
    const img = imageBlockFromPath(path);
    if (img) {
      images.push(img);
      return `[image: ${name}]`;
    }
    return `[image: ${name} (unavailable)]`;
  });
  return { text, images };
}

function fileContentText(c: unknown): string {
  if (!c || typeof c !== 'object') return '';
  return str((c as Record<string, unknown>).text);
}

function changeBlocks(stepId: string, changes: Record<string, unknown>[], sessionId: string): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  changes.forEach((c, i) => {
    const path = str(c.afterRelativePath) || str(c.beforeRelativePath);
    if (!path) return;
    const kind = !c.beforeRelativePath ? 'created' : !c.afterRelativePath ? 'deleted' : 'modified';
    const id = `${sessionId}-step-${stepId}-${i}`;
    blocks.push({
      type: 'tool_use',
      id,
      name: 'Edit',
      input: {
        file_path: path,
        old_string: fileContentText(c.beforeContent),
        new_string: fileContentText(c.afterContent),
      },
    });
    blocks.push({ type: 'tool_result', tool_use_id: id, content: `${kind}: ${path}` });
  });
  return blocks;
}

function stepToBlocks(stepId: string, agg: StepAgg, sessionId: string): ContentBlock[] {
  if (agg.changes && agg.changes.length > 0) {
    return changeBlocks(stepId, agg.changes, sessionId);
  }

  const id = `${sessionId}-step-${stepId}`;
  let name: string;
  const input: Record<string, unknown> = {};
  const resultText = agg.details ?? '';

  if (agg.skill) {
    name = 'Skill';
    input.skill = agg.skill.name;
    if (agg.skill.path) input.path = agg.skill.path;
  } else if (agg.command) {
    name = 'Bash';
    input.command = agg.command;
  } else if (agg.files && agg.files.length > 0) {
    name = 'view';
    input.files = agg.files;
    if (agg.label) input.label = agg.label;
  } else {
    name = 'tool';
    if (agg.label) input.action = agg.label;
  }
  if (agg.status) input.status = agg.status;

  return [
    { type: 'tool_use', id, name, input },
    { type: 'tool_result', tool_use_id: id, content: resultText },
  ];
}

interface IndexMeta {
  title: string;
  cwd: string;
  createdAt: string;
}

function readIndexMeta(eventsPath: string, sessionId: string): IndexMeta {
  const empty: IndexMeta = { title: '', cwd: '', createdAt: '' };
  const indexPath = join(dirname(dirname(eventsPath)), 'index.jsonl');
  let raw: string;
  try {
    raw = readFileSync(indexPath, 'utf8');
  } catch {
    return empty;
  }
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t) as Record<string, unknown>;
      if (str(o.sessionId) === sessionId) {
        const created = num(o.createdAt);
        return {
          title: str(o.taskName),
          cwd: str(o.projectDir),
          createdAt: created > 0 ? new Date(created).toISOString() : '',
        };
      }
    } catch {}
  }
  return empty;
}

export function parseSession(eventsPath: string): JunieSession | null {
  let raw: string;
  try {
    raw = readFileSync(eventsPath, 'utf8');
  } catch {
    return null;
  }

  const sessionId = basename(dirname(eventsPath));
  const meta = readIndexMeta(eventsPath, sessionId);
  let cwd = meta.cwd;
  let title = meta.title;

  const events: (UserEvent | AssistantEvent)[] = [];
  let seq = 0;
  let prevUuid: string | null = null;
  let lastTs = meta.createdAt;

  let assistantOpen = false;
  let steps = new Map<string, StepAgg>();
  let resultSteps = new Map<string, string>();
  let usage = zeroUsage();
  let model = '';
  let turnTs = '';

  const flushAssistant = (): void => {
    if (!assistantOpen) return;
    const blocks: ContentBlock[] = [];
    for (const [stepId, agg] of steps) {
      for (const b of stepToBlocks(stepId, agg, sessionId)) blocks.push(b);
    }
    const finalText = [...resultSteps.values()].join('\n\n').trim();
    if (finalText) blocks.push({ type: 'text', text: finalText });

    const hadContent = blocks.length > 0;
    const turnUsage: MessageUsage = usage;
    const turnModel = model;
    const ts = turnTs || lastTs;
    assistantOpen = false;
    steps = new Map();
    resultSteps = new Map();
    usage = zeroUsage();
    model = '';
    turnTs = '';
    if (!hadContent) return;

    const uuid = `${sessionId}-${seq++}`;
    events.push({
      uuid,
      parentUuid: prevUuid,
      sessionId,
      timestamp: ts,
      cwd: cwd || UNKNOWN_CWD,
      isSidechain: false,
      type: 'assistant',
      message: { role: 'assistant', model: turnModel, content: blocks, usage: turnUsage },
    } as AssistantEvent);
    prevUuid = uuid;
  };

  const pushUser = (prompt: string, images: ImageBlock[]): void => {
    const content: ContentBlock[] = [];
    if (prompt) content.push({ type: 'text', text: prompt });
    for (const img of images) content.push(img);
    if (content.length === 0) return;
    const uuid = `${sessionId}-${seq++}`;
    events.push({
      uuid,
      parentUuid: prevUuid,
      sessionId,
      timestamp: lastTs,
      cwd: cwd || UNKNOWN_CWD,
      isSidechain: false,
      type: 'user',
      message: { role: 'user', content },
    } as UserEvent);
    prevUuid = uuid;
  };

  const ensureAssistant = (): void => {
    if (!assistantOpen) {
      assistantOpen = true;
      turnTs = lastTs;
    }
  };

  const mergeStep = (ae: Record<string, unknown>): void => {
    const stepId = str(ae.stepId);
    if (!stepId) return;
    ensureAssistant();
    const agg = steps.get(stepId) ?? { order: steps.size };
    if (typeof ae.text === 'string') agg.label = ae.text;
    if (typeof ae.command === 'string') agg.command = ae.command;
    if (ae.toolType === 'Skill' && typeof ae.skillName === 'string' && ae.skillName) {
      agg.skill = { name: ae.skillName, ...(typeof ae.skillPath === 'string' ? { path: ae.skillPath } : {}) };
    }
    if (Array.isArray(ae.files)) agg.files = ae.files;
    if (Array.isArray(ae.changes)) agg.changes = ae.changes as Record<string, unknown>[];
    if (typeof ae.details === 'string' && ae.details) agg.details = ae.details;
    if (typeof ae.status === 'string') agg.status = ae.status;
    steps.set(stepId, agg);
  };

  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    const kind = str(o.kind);

    if (kind === 'UserPromptEvent') {
      flushAssistant();
      const { text, images } = extractPromptImages(str(o.prompt));
      pushUser(text, [...images, ...attachmentImages(o.customAttachments)]);
      continue;
    }
    if (kind !== 'SessionA2uxEvent') continue;

    const ts = num(o.timestampMs);
    if (ts > 0) lastTs = new Date(ts).toISOString();

    const ev = (o.event ?? {}) as Record<string, unknown>;
    const ae = (ev.agentEvent ?? {}) as Record<string, unknown>;
    const aeKind = str(ae.kind);

    switch (aeKind) {
      case 'LlmResponseMetadataEvent': {
        ensureAssistant();
        const mu = Array.isArray(ae.modelUsage) ? ae.modelUsage : [];
        for (const m of mu) {
          if (!m || typeof m !== 'object') continue;
          const u = m as Record<string, unknown>;
          usage.input_tokens += num(u.inputTokens);
          usage.output_tokens += num(u.outputTokens);
          usage.cache_read_input_tokens += num(u.cacheInputTokens);
          usage.cache_creation_input_tokens += num(u.cacheCreateTokens);
          if (str(u.model)) model = str(u.model);
        }
        break;
      }
      case 'AgentTaskNameUpdatedEvent':
        if (str(ae.name)) title = str(ae.name);
        break;
      case 'CurrentDirectoryUpdatedEvent':
        if (!cwd && str(ae.currentDirectory)) cwd = str(ae.currentDirectory);
        break;
      case 'ResultBlockUpdatedEvent':
        ensureAssistant();
        if (str(ae.result)) resultSteps.set(str(ae.stepId), str(ae.result));
        break;
      case 'ToolBlockUpdatedEvent':
      case 'TerminalBlockUpdatedEvent':
      case 'ViewFilesBlockUpdatedEvent':
      case 'FileChangesBlockUpdatedEvent':
        mergeStep(ae);
        break;
      default:
        break;
    }
  }
  flushAssistant();

  return { sessionId, cwd: cwd || UNKNOWN_CWD, title, events };
}

export function toCanonicalRows(session: JunieSession, filePath: string): CanonicalRow[] {
  return session.events.map((e) => {
    const msg = (e as AssistantEvent | UserEvent).message;
    const arr = Array.isArray(msg.content) ? msg.content : [];
    const usage = (msg as { usage?: MessageUsage }).usage;
    const text = arr
      .map((b) =>
        b.type === 'text'
          ? b.text
          : b.type === 'tool_use'
            ? `${b.name} ${JSON.stringify(b.input)}`
            : '',
      )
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
      input_tokens: num(usage?.input_tokens),
      output_tokens: num(usage?.output_tokens),
      cache_read_tokens: num(usage?.cache_read_input_tokens),
      cache_write_tokens: num(usage?.cache_creation_input_tokens),
      cache_write_1h_tokens: 0,
      service_tier: null,
      speed: null,
      is_sidechain: false,
      tool_use_count: arr.filter((b) => b.type === 'tool_use').length,
      tool_names: toolNamesCsv(arr),
      tool_error_count: null,
      tool_error_text: null,
      skill_names: skillNamesCsv(arr),
      subagent_names: '',
      text_content: text,
      title: session.title,
    };
  });
}
