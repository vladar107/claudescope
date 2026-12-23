import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { RawEvent } from '@claudescope/shared';
import { claudeHome, claudeProjectsDir } from '../../settings.js';
import { sqlPath, sqlString } from '../../db/duckdb.js';
import type { SessionData, SubagentSource } from '../../data/session-loader.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, SourceRoot, SyncFiles } from '../types.js';
import { NO_SHARED_FILES, isFileWithin, segmentsUnder } from '../sync-files.js';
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
    WHEN message IS NULL THEN NULL
    WHEN ${STRING_CONTENT} THEN json_extract_string(message, '$.content')
    ELSE blocks.block_text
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

function eventsProjectionSql(filePath: string): string {
  const path = sqlString(filePath);
  const readPath = sqlPath(filePath);
  const readFn = `read_ndjson(${readPath}, ${READ_OPTS}, columns={
    type:'VARCHAR', uuid:'VARCHAR', parentUuid:'VARCHAR', sessionId:'VARCHAR',
    timestamp:'VARCHAR', cwd:'VARCHAR', gitBranch:'VARCHAR', isSidechain:'BOOLEAN',
    message:'JSON', forkedFrom:'JSON', entrypoint:'VARCHAR'
  })`;

  return `
    SELECT
      ${path} AS file_path,
      sessionId AS session_id,
      uuid,
      parentUuid AS parent_uuid,
      json_extract_string(message, '$.role') AS role,
      type,
      try_cast(timestamp AS TIMESTAMP) AS ts,
      cwd,
      gitBranch AS git_branch,
      json_extract_string(message, '$.model') AS model,
      CAST(NULL AS VARCHAR) AS provider,
      CAST(NULL AS VARCHAR) AS pricing_model,
      COALESCE(try_cast(json_extract(message, '$.usage.input_tokens') AS BIGINT), 0) AS input_tokens,
      COALESCE(try_cast(json_extract(message, '$.usage.output_tokens') AS BIGINT), 0) AS output_tokens,
      COALESCE(try_cast(json_extract(message, '$.usage.cache_read_input_tokens') AS BIGINT), 0) AS cache_read_tokens,
      COALESCE(try_cast(json_extract(message, '$.usage.cache_creation_input_tokens') AS BIGINT), 0) AS cache_write_tokens,
      COALESCE(try_cast(json_extract(message, '$.usage.cache_creation.ephemeral_1h_input_tokens') AS BIGINT), 0) AS cache_write_1h_tokens,
      json_extract_string(message, '$.usage.service_tier') AS service_tier,
      CASE WHEN json_extract_string(message, '$.usage.speed') = 'fast' THEN 'fast' ELSE NULL END AS speed,
      COALESCE(isSidechain, FALSE) AS is_sidechain,
      FALSE AS usage_only,
      ${TOOL_USE_COUNT_EXPR} AS tool_use_count,
      ${TOOL_NAMES_EXPR} AS tool_names,
      ${TOOL_ERROR_COUNT_EXPR} AS tool_error_count,
      ${TOOL_ERROR_TEXT_EXPR} AS tool_error_text,
      ${SKILL_NAMES_EXPR} AS skill_names,
      ${SUBAGENT_NAMES_EXPR} AS subagent_names,
      ${TEXT_CONTENT_EXPR} AS text_content,
      json_extract_string(message, '$.id') AS message_id,
      json_extract_string(forkedFrom, '$.sessionId') AS forked_from_session_id,
      NULLIF(entrypoint, '') AS entrypoint,
      '' AS nested_tool_names
    FROM ${readFn}
    ${BLOCK_AGG_LATERAL}
    WHERE type IN ('user', 'assistant')`;
}

function auxProjections(filePath: string): AuxProjections {
  const path = sqlString(filePath);
  const readPath = sqlPath(filePath);
  const readFn = `read_ndjson(${readPath}, ${READ_OPTS}, columns={
    type:'VARCHAR', sessionId:'VARCHAR', aiTitle:'VARCHAR', customTitle:'VARCHAR',
    prNumber:'BIGINT', prRepository:'VARCHAR', prUrl:'VARCHAR'
  })`;
  const compactionReadFn = `read_ndjson(${readPath}, ${READ_OPTS}, columns={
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

function parseJsonl(path: string): RawEvent[] {
  const out: RawEvent[] = [];
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as RawEvent);
    } catch {}
  }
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

async function loadSession(sessionId: string, paths: string[]): Promise<SessionData> {
  const present = paths.filter((p) => existsSync(p));
  if (present.length === 0) return { mainEvents: [], subagents: [] };

  const marker = `${join(sessionId, 'subagents')}`;
  const mainFiles = present.filter((p) => !p.includes(marker)).sort();
  const subFiles = present.filter((p) => p.includes(marker)).sort();

  const mainEvents: RawEvent[] = [];
  for (const p of mainFiles) mainEvents.push(...parseJsonl(p));

  const subagents: SubagentSource[] = [];
  for (const p of subFiles) {
    const events = parseJsonl(p);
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
  get sourceDir() {
    return claudeProjectsDir();
  },
  roots: () => [{ name: 'projects', path: claudeProjectsDir() }],
  discover,
  eventsProjectionSql,
  auxProjections,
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
