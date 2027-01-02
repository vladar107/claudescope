import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { RawEvent } from '@claudescope/shared';
import { claudeHome, claudeProjectsDir } from '../../settings.js';
import { eventsSelectList } from '../canonical.js';
import { sqlPath, sqlString } from '../../db/duckdb.js';
import type { LoadSessionOptions, SessionData, SubagentHead, SubagentSource } from '../../data/sessions/loader.js';
import type {
  AgentConnector,
  AuxProjections,
  ScanLine,
  ScanText,
  SecretScanSource,
  SubagentFiles,
  SyncFiles,
} from '../types.js';
import { rec, str } from '../json.js';
import { messageTexts, stringsIn } from '../scan-texts.js';
import { subagentLabel } from '../subagent-label.js';
import { NO_SHARED_FILES, isFileWithin, segmentsUnder } from '../sync-files.js';
import { SERVED_IMAGE_TYPES } from '../safe-image.js';
import { MAX_TOOL_ERROR_TEXT } from '../tool-errors.js';
import { globalMemory, memorySlugForCwd, projectMemory } from './memory.js';
import {
  claudeCodeHooks,
  claudeCodeInjectedTurnSql,
  claudeCodeMcpServers,
  claudeCodeMcpToolPrefix,
  claudeCodePlugins,
  claudeCodeProjectHooks,
  claudeCodeProjectPlugins,
  claudeCodeRefusalKindSql,
  claudeJsonPath,
} from './extensions.js';
import { discoverTranscripts } from './discover.js';
import { claudeInterAgentSignals } from './inter-agent.js';
import { ATTACHMENT_COLUMN, IS_QUEUED_PROMPT, QUEUED_MESSAGE, queuedPromptAsUser } from './queued-prompt.js';
import { claudeCodeSkills } from './skills.js';
import { claudeCodeProjectSubagents, claudeCodeSubagents } from './subagents.js';
import { claudeCodeSessionClients } from './zed.js';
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
                lambda x: CASE WHEN json_extract_string(x, '$.type') = 'text'
                          THEN json_extract_string(x, '$.text') END
              ),
              lambda t: t IS NOT NULL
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

// Each extraction in the events projection copies `message`, so images left in it use many times their size in memory.
// A longer minimum length than 100 makes the pattern slow to compile, and every thread compiles it for every file.
function transcriptSql(readPath: string): string {
  return `
    SELECT * EXCLUDE (attachment, is_queued) REPLACE (
      CASE WHEN is_queued THEN 'user' ELSE type END AS type,
      CASE WHEN is_queued OR type IN ('user', 'assistant') THEN
        regexp_replace(
          (CASE WHEN is_queued THEN ${QUEUED_MESSAGE} ELSE message END)::VARCHAR,
          '"data":"[A-Za-z0-9+/=]{100,}"', '"data":""', 'g'
        )::JSON
      END AS message
    )
    FROM (SELECT *, ${IS_QUEUED_PROMPT} AS is_queued FROM read_ndjson(${sqlPath(readPath)}, ${READ_OPTS}, columns={
      type:'VARCHAR', uuid:'VARCHAR', parentUuid:'VARCHAR', sessionId:'VARCHAR',
      timestamp:'VARCHAR', cwd:'VARCHAR', gitBranch:'VARCHAR', isSidechain:'BOOLEAN',
      message:'JSON', forkedFrom:'JSON', entrypoint:'VARCHAR',
      aiTitle:'VARCHAR', customTitle:'VARCHAR',
      prNumber:'BIGINT', prRepository:'VARCHAR', prUrl:'VARCHAR',
      subtype:'VARCHAR', isCompactSummary:'BOOLEAN', compactMetadata:'JSON',
      ${ATTACHMENT_COLUMN}
    }))
    WHERE is_queued OR type IN ('user', 'assistant', 'system', 'ai-title', 'custom-title', 'pr-link')`;
}

function eventsProjectionSql(filePath: string, source = `(${transcriptSql(filePath)})`): string {
  const path = sqlString(filePath);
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

  return `
    SELECT
      ${columns}
    FROM (SELECT * FROM ${source} WHERE type IN ('user', 'assistant'))
    ${BLOCK_AGG_LATERAL}`;
}

function auxProjections(filePath: string, source = `(${transcriptSql(filePath)})`): AuxProjections {
  const path = sqlString(filePath);
  return {
    titles: `
      SELECT sessionId,
             COALESCE(
               NULLIF(trim(last(customTitle) FILTER (WHERE type = 'custom-title' AND customTitle IS NOT NULL)), ''),
               last(aiTitle) FILTER (WHERE type = 'ai-title' AND aiTitle IS NOT NULL)
             ) AS title
      FROM ${source}
      WHERE type IN ('ai-title', 'custom-title') AND sessionId IS NOT NULL
      GROUP BY sessionId`,
    prLinks: `
      SELECT sessionId,
             arg_max(prNumber, prUrl) AS pr_number,
             arg_max(prRepository, prUrl) AS pr_repository,
             max(prUrl) AS pr_url
      FROM ${source}
      WHERE type = 'pr-link' AND sessionId IS NOT NULL AND prUrl IS NOT NULL
        AND regexp_matches(prUrl, '^https?://')
      GROUP BY sessionId`,
    // Some transcripts record both a boundary and a summary for one compaction.
    compactions: `
      WITH marks AS MATERIALIZED (
        SELECT type, uuid, sessionId, timestamp, isSidechain, compactMetadata
        FROM ${source}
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

// Also the records that no message shows: an attachment or a stored API request can hold what a message does not.
function textsOf(record: unknown): ScanLine | null {
  const { message, toolUseResult, ...rest } = rec(queuedPromptAsUser(record));
  const sessionId = str(rest.sessionId);
  if (!sessionId) return null;
  const { role, content, ...restOfMessage } = rec(message);
  const texts: ScanText[] = [
    ...messageTexts(str(role), content),
    { place: 'tool_output', strings: stringsIn(toolUseResult) },
    { place: 'other', strings: stringsIn([rest, restOfMessage]) },
  ];
  return {
    sessionId,
    uuid: str(rest.uuid) || null,
    ts: str(rest.timestamp) || null,
    forkedFrom: str(rec(rest.forkedFrom).sessionId) || null,
    texts,
  };
}

const secretScan: SecretScanSource = { linesPath: (filePath) => filePath, isReady: () => true, textsOf };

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

const TYPE_KEY = Buffer.from('"type":"');
// The thread is built from the first four. The last marks the images that count towards the limit.
const READ_TYPES = ['user"', 'assistant"', 'system"', 'queued_command"', 'image"'].map((t) => Buffer.from(t));

// Looks at every type in the line, because the record's own type can come after nested ones.
function namesReadType(line: Buffer): boolean {
  let at = line.indexOf(TYPE_KEY);
  if (at === -1) return true;
  for (; at !== -1; at = line.indexOf(TYPE_KEY, at)) {
    at += TYPE_KEY.length;
    if (READ_TYPES.some((type) => line.subarray(at, at + type.length).equals(type))) return true;
  }
  return false;
}

const DATA_KEY = Buffer.from('"data":"');
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const MIN_CUT_BYTES = 1000;
const CUT_MARK = '<image data cut>';

function cutLongData(line: Buffer): Buffer {
  const parts: Buffer[] = [];
  let from = 0;
  for (let at = line.indexOf(DATA_KEY); at !== -1; at = line.indexOf(DATA_KEY, at)) {
    const start = at + DATA_KEY.length;
    const end = line.indexOf(QUOTE, start);
    if (end === -1) break;
    at = end;
    if (end - start < MIN_CUT_BYTES || line.subarray(start, end).includes(BACKSLASH)) continue;
    parts.push(line.subarray(from, start), Buffer.from(CUT_MARK));
    from = end;
  }
  return parts.length === 0 ? line : Buffer.concat([...parts, line.subarray(from)]);
}

function holdsCutMark(value: unknown): boolean {
  if (typeof value === 'object' && value !== null) return Object.values(value).some(holdsCutMark);
  return value === CUT_MARK;
}

function parseLine(line: Buffer, budget: ImageBudget, previousTime: string): RawEvent | undefined {
  const parse = (bytes: Buffer): RawEvent | undefined => {
    const text = bytes.toString('utf8').trim();
    if (!text) return undefined;
    const event = queuedPromptAsUser(JSON.parse(text), previousTime) as RawEvent;
    dropUnusedData(event, budget);
    return event;
  };
  const cut = budget.chars === 0 ? cutLongData(line) : line;
  const event = parse(cut);
  // A mark that is left stood for data the answer keeps, such as a PDF.
  return cut !== line && holdsCutMark(event) ? parse(line) : event;
}

// Read in chunks: a transcript can exceed Node's longest string, and other requests run between chunks.
async function parseJsonl(
  path: string,
  budget: ImageBudget,
  signal?: AbortSignal,
  isLast?: (event: RawEvent) => boolean,
): Promise<RawEvent[]> {
  const out: RawEvent[] = [];
  let ended = false;
  let previousTime = '';
  const push = (parts: Buffer[]): void => {
    try {
      const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
      if (!namesReadType(line)) return;
      const event = parseLine(line, budget, previousTime);
      if (event === undefined) return;
      out.push(event);
      previousTime = timestampOf(event) || previousTime;
      ended = isLast?.(event) ?? false;
    } catch {}
  };
  let pending: Buffer[] = [];
  try {
    // Large chunks save the joining of long lines, and a buffer of this size is allocated for every
    // read, so a small file gets a small one.
    const maxChunk = isLast ? 1 << 16 : budget.chars === 0 ? 1 << 23 : 1 << 20;
    const highWaterMark = Math.min(maxChunk, Math.max(1 << 16, statSync(path).size));
    for await (const chunk of createReadStream(path, { highWaterMark, signal }) as AsyncIterable<Buffer>) {
      let start = 0;
      for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
        push([...pending, chunk.subarray(start, end)]);
        if (ended) return out;
        pending = [];
        start = end + 1;
      }
      pending.push(chunk.subarray(start));
    }
  } catch {
    signal?.throwIfAborted();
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

function isSubagentFile(sessionId: string, path: string): boolean {
  return path.includes(join(sessionId, 'subagents'));
}

function headOf(path: string, events: RawEvent[]): SubagentHead {
  const meta = readSubagentMeta(path);
  const slug = firstSlug(events);
  const workflowId = workflowIdFromPath(path);
  const prompt = firstUserPrompt(events);
  return {
    agentId: agentIdFromPath(path),
    agentType: meta.agentType,
    description: meta.description || (prompt ? subagentLabel(prompt) : ''),
    ...(meta.toolUseId ? { toolUseId: meta.toolUseId } : {}),
    ...(meta.parentAgentId ? { parentAgentId: meta.parentAgentId } : {}),
    ...(slug ? { slug } : {}),
    ...(prompt ? { prompt } : {}),
    ...(workflowId ? { workflowId } : {}),
  };
}

const subagentFiles: SubagentFiles = {
  agentIdOf: (sessionId, path) => (isSubagentFile(sessionId, path) ? agentIdFromPath(path) : undefined),
  async readHead(path, signal) {
    const isPrompt = (event: RawEvent): boolean => firstUserPrompt([event]) !== undefined;
    const events = await parseJsonl(path, { chars: 0 }, signal, isPrompt);
    return { ...headOf(path, events), events };
  },
};

async function loadSession(
  sessionId: string,
  paths: string[],
  opts: LoadSessionOptions = {},
): Promise<SessionData> {
  const budget = { chars: opts.imageChars ?? DEFAULT_IMAGE_CHARS };
  opts.signal?.throwIfAborted();
  const present = paths.filter((p) => existsSync(p));
  if (present.length === 0) return { mainEvents: [], subagents: [] };

  const mainFiles = present.filter((p) => !isSubagentFile(sessionId, p));
  const subFiles = present.filter((p) => isSubagentFile(sessionId, p));

  const mainEvents: RawEvent[] = [];
  for (const p of mainFiles) for (const e of await parseJsonl(p, budget, opts.signal)) mainEvents.push(e);

  const subagents: SubagentSource[] = [];
  for (const p of subFiles) {
    const events = await parseJsonl(p, budget, opts.signal);
    events.sort((a, b) => timestampOf(a).localeCompare(timestampOf(b)));
    subagents.push({ ...headOf(p, events), events });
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
  indexRevision: 2,
  get sourceDir() {
    return claudeProjectsDir();
  },
  roots: () => [{ name: 'projects', path: claudeProjectsDir() }],
  discover: discoverTranscripts,
  transcriptSql,
  eventsProjectionSql,
  auxProjections,
  secretScan,
  sessionClients: claudeCodeSessionClients,
  loadSession,
  subagentFiles,
  fixedEditCalls: true,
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
  injectedTurnSql: claudeCodeInjectedTurnSql,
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
