import { spawn } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { RawEvent } from '@claudescope/shared';
import { claudeHome, claudeProjectsDir } from '../../settings.js';
import { eventsSelectList } from '../canonical.js';
import { sqlPath, sqlString } from '../../db/duckdb.js';
import type { LoadSessionOptions, SessionData, SubagentSource } from '../../data/sessions/loader.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, ProjectionSource, SourceRoot, SyncFiles } from '../types.js';
import { NO_SHARED_FILES, isFileWithin, segmentsUnder } from '../sync-files.js';
import { SERVED_IMAGE_TYPES } from '../safe-image.js';
import { MAX_TOOL_ERROR_TEXT } from '../tool-errors.js';
import { globalMemory, memorySlugForCwd, projectMemory } from './memory.js';
import {
  claudeCodeHooks,
  claudeCodeMcpServers,
  claudeCodeMcpToolPrefix,
  claudeCodePlugins,
  claudeCodeProjectHooks,
  claudeCodeProjectPlugins,
  claudeCodeRefusalKindSql,
  claudeJsonPath,
} from './extensions.js';
import { claudeInterAgentSignals } from './inter-agent.js';
import { claudeCodeSkills } from './skills.js';
import { claudeCodeProjectSubagents, claudeCodeSubagents } from './subagents.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';
import { projectMcpJson, projectSkillsIn } from '../project-extensions.js';

const READ_OPTS = `union_by_name=true, format='newline_delimited', maximum_object_size=268435456, ignore_errors=true`;

const ERROR_BODY = `
        CASE json_type(b.value, '$.content')
          WHEN 'VARCHAR' THEN json_extract_string(b.value, '$.content')
          WHEN 'ARRAY' THEN array_to_string(
            list_filter(
              list_transform(
                CAST(json_extract(b.value, '$.content') AS JSON[]),
                x -> CASE WHEN json_extract_string(x, '$.type') = 'text'
                          THEN json_extract_string(x, '$.text') END
              ),
              t -> t IS NOT NULL
            ), chr(10))
        END`;

const BLOCK_AGG_LATERAL = `
  LEFT JOIN LATERAL (
    SELECT
      count(*) FILTER (
        WHERE json_extract_string(b.value, '$.type') = 'tool_use'
      ) AS tool_use_count,
      string_agg(json_extract_string(b.value, '$.name'), ',') FILTER (
        WHERE json_extract_string(b.value, '$.type') = 'tool_use'
          AND json_extract_string(b.value, '$.name') IS NOT NULL
      ) AS tool_names,
      count(*) FILTER (
        WHERE json_extract_string(b.value, '$.type') = 'tool_result'
          AND json_extract_string(b.value, '$.is_error') = 'true'
      ) AS tool_error_count,
      string_agg(${ERROR_BODY}, chr(10)) FILTER (
        WHERE json_extract_string(b.value, '$.type') = 'tool_result'
          AND json_extract_string(b.value, '$.is_error') = 'true'
      ) AS tool_error_text,
      string_agg(json_extract_string(b.value, '$.input.skill'), ',') FILTER (
        WHERE json_extract_string(b.value, '$.type') = 'tool_use'
          AND json_extract_string(b.value, '$.name') = 'Skill'
          AND json_type(b.value, '$.input.skill') = 'VARCHAR'
          AND json_extract_string(b.value, '$.input.skill') <> ''
          AND NOT contains(json_extract_string(b.value, '$.input.skill'), ',')
      ) AS skill_names,
      string_agg(json_extract_string(b.value, '$.input.subagent_type'), ',') FILTER (
        WHERE json_extract_string(b.value, '$.type') = 'tool_use'
          AND json_extract_string(b.value, '$.name') IN ('Task', 'Agent')
          AND json_type(b.value, '$.input.subagent_type') = 'VARCHAR'
          AND json_extract_string(b.value, '$.input.subagent_type') <> ''
          AND NOT contains(json_extract_string(b.value, '$.input.subagent_type'), ',')
      ) AS subagent_names,
      string_agg(
        coalesce(
          json_extract_string(b.value, '$.text'),
          json_extract_string(b.value, '$.thinking')
        ),
        ' '
      ) FILTER (
        WHERE json_extract_string(b.value, '$.type') IN ('text', 'thinking')
      ) AS block_text
    FROM json_each(message, '$.content') AS b
  ) blocks ON TRUE`;

const STRING_CONTENT = `json_type(message -> '$.content') = 'VARCHAR'`;

const TEXT_CONTENT_EXPR = `
  CASE
    WHEN message IS NULL THEN ''
    WHEN ${STRING_CONTENT} THEN json_extract_string(message, '$.content')
    ELSE COALESCE(blocks.block_text, '')
  END`;

const TOOL_USE_COUNT_EXPR = `
  CASE
    WHEN message IS NULL OR ${STRING_CONTENT} THEN 0
    ELSE COALESCE(blocks.tool_use_count, 0)
  END`;

const TOOL_ERROR_COUNT_EXPR = `
  CASE
    WHEN message IS NULL OR ${STRING_CONTENT} THEN 0
    ELSE COALESCE(blocks.tool_error_count, 0)
  END`;

const TOOL_NAMES_EXPR = `
  CASE
    WHEN message IS NULL OR ${STRING_CONTENT} THEN ''
    ELSE COALESCE(blocks.tool_names, '')
  END`;

const TOOL_ERROR_TEXT_EXPR = `
  CASE
    WHEN message IS NULL OR ${STRING_CONTENT} THEN NULL
    ELSE left(blocks.tool_error_text, ${MAX_TOOL_ERROR_TEXT})
  END`;

const SKILL_NAMES_EXPR = `
  CASE
    WHEN message IS NULL OR ${STRING_CONTENT} THEN ''
    ELSE COALESCE(blocks.skill_names, '')
  END`;

const SUBAGENT_NAMES_EXPR = `
  CASE
    WHEN message IS NULL OR ${STRING_CONTENT} THEN ''
    ELSE COALESCE(blocks.subagent_names, '')
  END`;

function discover(root: SourceRoot): DiscoveredFile[] {
  const out: DiscoveredFile[] = [];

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
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const st = statSync(full);
          out.push({ path: full, mtimeMs: Math.floor(st.mtimeMs), size: st.size });
        } catch {}
      }
    }
  };

  walk(root.path);
  return out;
}

const IMAGE_DATA_CUT = `regexp_replace(message::VARCHAR, '"data":"[A-Za-z0-9+/=]{1000,}"', '"data":""', 'g')::JSON`;

// PROTOTYPE (CLA-70, PROTO_ONESCAN / PROTO_TAIL): the columns of all four projections in one read.
function rawStageSql(filePath: string, readPath?: string): string {
  return `
    SELECT * REPLACE (CASE WHEN type IN ('user', 'assistant') THEN ${IMAGE_DATA_CUT} END AS message)
    FROM read_ndjson(${sqlPath(readPath ?? filePath)}, ${READ_OPTS}, columns={
      type:'VARCHAR', uuid:'VARCHAR', parentUuid:'VARCHAR', sessionId:'VARCHAR',
      timestamp:'VARCHAR', cwd:'VARCHAR', gitBranch:'VARCHAR', isSidechain:'BOOLEAN',
      message:'JSON', forkedFrom:'JSON', entrypoint:'VARCHAR',
      aiTitle:'VARCHAR', customTitle:'VARCHAR', prNumber:'BIGINT', prRepository:'VARCHAR', prUrl:'VARCHAR',
      subtype:'VARCHAR', isCompactSummary:'BOOLEAN', compactMetadata:'JSON'
    })`;
}

function eventsProjectionSql(filePath: string, source?: ProjectionSource): string {
  const path = sqlString(filePath);
  const readPath = sqlPath(filePath);
  const readFn = `read_ndjson(${readPath}, ${READ_OPTS}, columns={
    type:'VARCHAR', uuid:'VARCHAR', parentUuid:'VARCHAR', sessionId:'VARCHAR',
    timestamp:'VARCHAR', cwd:'VARCHAR', gitBranch:'VARCHAR', isSidechain:'BOOLEAN',
    message:'JSON', forkedFrom:'JSON', entrypoint:'VARCHAR'
  })`;

  const usageTokens = (field: string): string =>
    `COALESCE(try_cast(json_extract(message, '$.usage.${field}') AS BIGINT), 0)`;
  const columns = eventsSelectList({
    file_path: path,
    session_id: 'sessionId',
    uuid: 'uuid',
    parent_uuid: 'parentUuid',
    role: "json_extract_string(message, '$.role')",
    type: 'type',
    ts: 'try_cast(timestamp AS TIMESTAMP)',
    cwd: 'cwd',
    git_branch: 'gitBranch',
    model: "NULLIF(json_extract_string(message, '$.model'), '')",
    input_tokens: usageTokens('input_tokens'),
    output_tokens: usageTokens('output_tokens'),
    cache_read_tokens: usageTokens('cache_read_input_tokens'),
    cache_write_tokens: usageTokens('cache_creation_input_tokens'),
    cache_write_1h_tokens: usageTokens('cache_creation.ephemeral_1h_input_tokens'),
    service_tier: "json_extract_string(message, '$.usage.service_tier')",
    speed: "CASE WHEN json_extract_string(message, '$.usage.speed') = 'fast' THEN 'fast' ELSE NULL END",
    is_sidechain: 'COALESCE(isSidechain, FALSE)',
    tool_use_count: TOOL_USE_COUNT_EXPR,
    tool_names: TOOL_NAMES_EXPR,
    tool_error_count: TOOL_ERROR_COUNT_EXPR,
    tool_error_text: TOOL_ERROR_TEXT_EXPR,
    skill_names: SKILL_NAMES_EXPR,
    subagent_names: SUBAGENT_NAMES_EXPR,
    text_content: TEXT_CONTENT_EXPR,
    message_id: "json_extract_string(message, '$.id')",
    forked_from_session_id: "json_extract_string(forkedFrom, '$.sessionId')",
    entrypoint: "NULLIF(entrypoint, '')",
  });

  // Each extraction below copies `message`, so images left in it use many times their size in memory.
  return `
    SELECT
      ${columns}
    FROM (
      ${
        source
          ? `SELECT * FROM ${source.table} WHERE type IN ('user', 'assistant')`
          : `SELECT * REPLACE (${IMAGE_DATA_CUT} AS message) FROM ${readFn} WHERE type IN ('user', 'assistant')`
      }
    )
    ${BLOCK_AGG_LATERAL}`;
}

function auxProjections(filePath: string, source?: ProjectionSource): AuxProjections {
  const path = sqlString(filePath);
  const readPath = sqlPath(filePath);
  const readFn = source?.table ?? `read_ndjson(${readPath}, ${READ_OPTS}, columns={
    type:'VARCHAR', sessionId:'VARCHAR', aiTitle:'VARCHAR', customTitle:'VARCHAR',
    prNumber:'BIGINT', prRepository:'VARCHAR', prUrl:'VARCHAR'
  })`;
  const compactionReadFn = source?.table ?? `read_ndjson(${readPath}, ${READ_OPTS}, columns={
    type:'VARCHAR', subtype:'VARCHAR', isCompactSummary:'BOOLEAN', uuid:'VARCHAR',
    sessionId:'VARCHAR', timestamp:'VARCHAR', isSidechain:'BOOLEAN',
    compactMetadata:'JSON'
  })`;
  return {
    titles: `
      SELECT sessionId,
             COALESCE(
               NULLIF(trim(last(customTitle) FILTER (WHERE type = 'custom-title' AND customTitle IS NOT NULL)), ''),
               last(aiTitle) FILTER (WHERE type = 'ai-title' AND aiTitle IS NOT NULL)
             ) AS title
      FROM ${readFn}
      WHERE type IN ('ai-title', 'custom-title') AND sessionId IS NOT NULL
      GROUP BY sessionId
      HAVING title IS NOT NULL`,
    prLinks: `
      SELECT sessionId,
             arg_max(prNumber, prUrl) AS pr_number,
             arg_max(prRepository, prUrl) AS pr_repository,
             max(prUrl) AS pr_url
      FROM ${readFn}
      WHERE type = 'pr-link' AND sessionId IS NOT NULL AND prUrl IS NOT NULL
        AND regexp_matches(prUrl, '^https?://')
      GROUP BY sessionId`,
    // Some transcripts record both a boundary and a summary for one compaction.
    compactions: `
      WITH marks AS MATERIALIZED (
        SELECT type, uuid, sessionId, timestamp, isSidechain, compactMetadata
        FROM ${compactionReadFn}
        WHERE sessionId IS NOT NULL
          AND ((type = 'system' AND subtype = 'compact_boundary')
               OR (type = 'user' AND COALESCE(isCompactSummary, FALSE)))
      )
      SELECT
        ${path} AS file_path,
        sessionId AS session_id,
        uuid,
        try_cast(timestamp AS TIMESTAMP) AS ts,
        COALESCE(isSidechain, FALSE) AS is_sidechain,
        json_extract_string(compactMetadata, '$.trigger') AS trigger,
        try_cast(json_extract(compactMetadata, '$.preTokens') AS BIGINT) AS pre_tokens,
        try_cast(json_extract(compactMetadata, '$.postTokens') AS BIGINT) AS post_tokens
      FROM marks
      WHERE type = 'system' OR NOT EXISTS (SELECT 1 FROM marks WHERE type = 'system')`,
  };
}

const NEWLINE = 0x0a;

// One JSON response holds about 536 million characters, text included.
const DEFAULT_IMAGE_CHARS = 400_000_000;

interface ImageBudget {
  chars: number;
}

function limitImages(value: unknown, budget: ImageBudget): void {
  if (Array.isArray(value)) {
    for (const part of value) limitImages(part, budget);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const { type, content, source } = value as Partial<{
    type: string;
    content: unknown;
    source: { type?: string; media_type?: string; data?: unknown };
  }>;
  if (type === 'tool_result') limitImages(content, budget);
  if (type !== 'image' || source?.type !== 'base64' || typeof source.data !== 'string') return;
  if (!SERVED_IMAGE_TYPES.has(source.media_type ?? '')) return;
  const { length } = source.data;
  if (length > budget.chars) source.data = '';
  else budget.chars -= length;
}

// Screenshots are nearly all of a multi-gigabyte session, and `toolUseResult` repeats each one.
// Keeping them would exceed the heap limit, which ends the process.
function dropUnusedData(event: RawEvent, budget: ImageBudget): void {
  const record = event as { toolUseResult?: unknown; message?: { content?: unknown }; attachment?: { prompt?: unknown } };
  delete record.toolUseResult;
  limitImages(record.message?.content, budget);
  limitImages(record.attachment, budget);
  limitImages(record.attachment?.prompt, budget);
}

// PROTOTYPE (CLA-70, PROTO_BYTECUT=1): when no image data is wanted, cut it out of the bytes, so
// that it is never decoded into a string nor parsed. Same pattern as the index projection:
// "data":"<1000 or more base64 characters>".
const BYTECUT = process.env.PROTO_BYTECUT === '1';
const DATA_KEY = Buffer.from('"data":"');
const QUOTE = 0x22;
const MIN_CUT = 1000;
const BASE64_BYTE = (() => {
  const table = new Uint8Array(256);
  for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=') table[c.charCodeAt(0)] = 1;
  return table;
})();

function isBase64(line: Buffer, start: number, end: number): boolean {
  // The whole value is checked only at its edges: a full check in JavaScript costs as much as the parse.
  const edge = 512;
  for (let i = start; i < Math.min(end, start + edge); i++) if (!BASE64_BYTE[line[i] as number]) return false;
  for (let i = Math.max(start, end - edge); i < end; i++) if (!BASE64_BYTE[line[i] as number]) return false;
  return !line.subarray(start, end).includes(0x20);
}

export function cutImageData(line: Buffer): Buffer {
  let at = line.indexOf(DATA_KEY);
  if (at === -1) return line;
  const parts: Buffer[] = [];
  let from = 0;
  while (at !== -1) {
    const start = at + DATA_KEY.length;
    const end = line.indexOf(QUOTE, start);
    if (end === -1) break;
    if (end - start >= MIN_CUT && isBase64(line, start, end)) {
      parts.push(line.subarray(from, start));
      from = end;
    }
    at = line.indexOf(DATA_KEY, end + 1);
  }
  if (parts.length === 0) return line;
  parts.push(line.subarray(from));
  return Buffer.concat(parts);
}

// PROTOTYPE (CLA-70, PROTO_HELPER=<executable>): a native helper cuts the image data and this
// process reads what is left from its output.
const HELPER = process.env.PROTO_HELPER;

async function* helperOutput(path: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const child = spawn(HELPER as string, [path], { stdio: ['ignore', 'pipe', 'inherit'], signal });
  for await (const chunk of child.stdout as AsyncIterable<Buffer>) yield chunk;
}

// Read in chunks: a transcript can exceed Node's longest string, and other requests run between chunks.
// PROTOTYPE (CLA-70, PROTO_SKIP=1): the thread is built from user, assistant and system records
// alone, so a line that names none of these types is dropped before it becomes a string.
const SKIP = process.env.PROTO_SKIP === '1';
const TYPE_KEY = Buffer.from('"type":"');
const USED_TYPES = ['user"', 'assistant"', 'system"'].map((t) => Buffer.from(t));

function namesUsedType(line: Buffer): boolean {
  for (let at = line.indexOf(TYPE_KEY); at !== -1; at = line.indexOf(TYPE_KEY, at + TYPE_KEY.length)) {
    const value = at + TYPE_KEY.length;
    for (const type of USED_TYPES) {
      if (value + type.length <= line.length && line.compare(type, 0, type.length, value, value + type.length) === 0) return true;
    }
  }
  // Compact JSON is what Claude Code writes; any other spacing is parsed as before.
  return line.includes('"type": ');
}

async function parseJsonl(path: string, budget: ImageBudget, signal?: AbortSignal): Promise<RawEvent[]> {
  const out: RawEvent[] = [];
  const viaHelper = HELPER !== undefined && budget.chars === 0;
  const cut = BYTECUT && budget.chars === 0 && !viaHelper;
  const push = (parts: Buffer[]): void => {
    try {
      const bytes = parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts);
      if (SKIP && !namesUsedType(bytes)) return;
      const line = (cut ? cutImageData(bytes) : bytes).toString('utf8').trim();
      if (!line) return;
      const event = JSON.parse(line) as RawEvent;
      dropUnusedData(event, budget);
      out.push(event);
    } catch {}
  };
  let pending: Buffer[] = [];
  try {
    // A screenshot line is several megabytes: larger chunks mean fewer lines to join from parts.
    const highWaterMark = cut ? Math.min(Number(process.env.PROTO_BYTECUT_CHUNK ?? 1 << 23), Math.max(1 << 16, statSync(path).size)) : 1 << 20;
    const chunks = viaHelper ? helperOutput(path, signal) : (createReadStream(path, { highWaterMark }) as AsyncIterable<Buffer>);
    for await (const chunk of chunks) {
      signal?.throwIfAborted();
      let start = 0;
      for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
        push([...pending, chunk.subarray(start, end)]);
        pending = [];
        start = end + 1;
      }
      pending.push(chunk.subarray(start));
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    return [];
  }
  push(pending);
  return out;
}

function timestampOf(e: RawEvent): string {
  return 'timestamp' in e && typeof e.timestamp === 'string' ? e.timestamp : '';
}

function agentIdFromPath(path: string): string {
  return basename(path).replace(/^agent-/, '').replace(/\.jsonl$/, '');
}

function readSubagentMeta(jsonlPath: string): {
  agentType: string;
  description: string;
  toolUseId?: string;
  parentAgentId?: string;
} {
  const metaPath = jsonlPath.replace(/\.jsonl$/, '.meta.json');
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      agentType?: unknown;
      description?: unknown;
      toolUseId?: unknown;
      parentAgentId?: unknown;
    };
    const toolUseId = typeof parsed.toolUseId === 'string' ? parsed.toolUseId : '';
    const parentAgentId = typeof parsed.parentAgentId === 'string' ? parsed.parentAgentId : '';
    return {
      agentType: typeof parsed.agentType === 'string' ? parsed.agentType : '',
      description: typeof parsed.description === 'string' ? parsed.description : '',
      ...(toolUseId ? { toolUseId } : {}),
      ...(parentAgentId ? { parentAgentId } : {}),
    };
  } catch {
    return { agentType: '', description: '' };
  }
}

function firstSlug(events: RawEvent[]): string | undefined {
  for (const e of events) {
    const slug = (e as unknown as Record<string, unknown>).slug;
    if (typeof slug === 'string' && slug.length > 0) return slug;
  }
  return undefined;
}

function workflowIdFromPath(path: string): string | undefined {
  const m = path.match(/[/\\]workflows[/\\]([^/\\]+)[/\\]/);
  return m ? m[1] : undefined;
}

function firstUserPrompt(events: RawEvent[]): string | undefined {
  for (const e of events) {
    if (e.type !== 'user') continue;
    const content = (e as { message?: { content?: unknown } }).message?.content;
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      const first = content.find(
        (b): b is { type: string; text: string } =>
          !!b && typeof b === 'object' && (b as { type?: string }).type === 'text',
      );
      text = first?.text ?? '';
    }
    if (text.trim().length > 0) return text;
  }
  return undefined;
}

function deriveLabel(prompt: string): string {
  const line = prompt.trim().split('\n')[0]?.trim() ?? '';
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

async function loadSession(
  sessionId: string,
  paths: string[],
  opts: LoadSessionOptions = {},
): Promise<SessionData> {
  const budget = { chars: opts.imageChars ?? DEFAULT_IMAGE_CHARS };
  const present = paths.filter((p) => existsSync(p));
  if (present.length === 0) return { mainEvents: [], subagents: [] };

  const marker = `${join(sessionId, 'subagents')}`;
  const mainFiles = present.filter((p) => !p.includes(marker)).sort();
  const subFiles = present.filter((p) => p.includes(marker)).sort();

  const mainEvents: RawEvent[] = [];
  for (const p of mainFiles) for (const e of await parseJsonl(p, budget, opts.signal)) mainEvents.push(e);

  const subagents: SubagentSource[] = [];
  for (const p of subFiles) {
    const events = await parseJsonl(p, budget, opts.signal);
    events.sort((a, b) => timestampOf(a).localeCompare(timestampOf(b)));
    const meta = readSubagentMeta(p);
    const slug = firstSlug(events);
    const workflowId = workflowIdFromPath(p);
    const prompt = firstUserPrompt(events);
    const description = meta.description || (prompt ? deriveLabel(prompt) : '');
    subagents.push({
      agentId: agentIdFromPath(p),
      agentType: meta.agentType,
      description,
      ...(meta.toolUseId ? { toolUseId: meta.toolUseId } : {}),
      ...(meta.parentAgentId ? { parentAgentId: meta.parentAgentId } : {}),
      ...(slug ? { slug } : {}),
      ...(prompt ? { prompt } : {}),
      ...(workflowId ? { workflowId } : {}),
      events,
    });
  }

  return { mainEvents, subagents };
}

const sync: SyncFiles = {
  companions(filePath, root) {
    if (!segmentsUnder(root.path, filePath)?.includes('subagents')) return [];
    const metaPath = filePath.replace(/\.jsonl$/, '.meta.json');
    return metaPath !== filePath && isFileWithin(dirname(filePath), metaPath) ? [metaPath] : [];
  },
  ...NO_SHARED_FILES,
};

export const claudeCodeConnector: AgentConnector = {
  id: 'claude-code',
  label: 'Claude Code',
  indexRevision: 1,
  get sourceDir() {
    return claudeProjectsDir();
  },
  roots: () => [{ name: 'projects', path: claudeProjectsDir() }],
  discover,
  eventsProjectionSql,
  auxProjections,
  rawStageSql,
  loadSession,
  sync,
  globalMemory,
  projectMemory,
  projectMemorySlug: memorySlugForCwd,
  interAgentSignals: claudeInterAgentSignals,
  skills: claudeCodeSkills,
  projectSkills: (dir) => projectSkillsIn(dir, ['.claude/skills']),
  subagents: claudeCodeSubagents,
  projectSubagents: claudeCodeProjectSubagents,
  mcpServers: claudeCodeMcpServers,
  projectMcpServers: (dir) => projectMcpJson(dir, ['.mcp.json']),
  mcpToolPrefix: claudeCodeMcpToolPrefix,
  refusalKindSql: claudeCodeRefusalKindSql,
  hooks: claudeCodeHooks,
  projectHooks: claudeCodeProjectHooks,
  plugins: claudeCodePlugins,
  projectPlugins: claudeCodeProjectPlugins,
  harnessConfig: () => [
    g('instructions', join(claudeHome(), 'CLAUDE.md')),
    p('instructions', 'CLAUDE.md'),
    g('settings', join(claudeHome(), 'settings.json'), 'permissions'),
    p('settings', '.claude/settings.json', 'permissions'),
    g('hooks', join(claudeHome(), 'settings.json'), 'hooks'),
    p('hooks', '.claude/settings.json', 'hooks'),
    g('skills', join(claudeHome(), 'skills')),
    g('subagents', join(claudeHome(), 'agents')),
    g('mcp', claudeJsonPath(), 'mcpServers'),
  ],
  resumeSpec: (id) => ({
    resumeArgv: ['claude', '--resume', id],
    forkArgv: ['claude', '--resume', id, '--fork-session'],
  }),
};
