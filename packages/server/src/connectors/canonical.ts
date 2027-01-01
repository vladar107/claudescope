import type { AssistantEvent, ContentBlock, MessageUsage, UserEvent } from '@claudescope/shared';
import { sqlString } from '../db/duckdb.js';
import { PROJECTED_COLUMNS, type EventColumn, type EventRow } from '../db/event-columns.js';
import { num } from './json.js';
import { messageTexts } from './scan-texts.js';
import { skillNamesCsv } from './skill-names.js';
import { subagentNamesCsv } from './subagent-names.js';
import { toolErrorCount, toolErrorText } from './tool-errors.js';
import { toolNamesCsv } from './tool-names.js';
import type { ScanText } from './types.js';

export interface CanonicalRow extends EventRow {
  title?: string;
  /** For the secret scan. The index has no such column. */
  scan_texts?: ScanText[];
  compaction_trigger?: string | null;
  compaction_pre_tokens?: number | null;
  compaction_post_tokens?: number | null;
}

/** The project of a chat that the user started outside of any project. Not for a folder that is only unknown. */
export const NO_PROJECT_CWD = '(no project)';

type RowIdentity = Pick<CanonicalRow, 'file_path' | 'session_id' | 'cwd' | 'is_sidechain'>;

const eventIds = (e: { uuid: string; parentUuid: string | null; timestamp: string }) => ({
  uuid: e.uuid,
  parent_uuid: e.parentUuid,
  ts: e.timestamp,
});

const NO_ACTIVITY = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  tool_use_count: 0,
  tool_names: '',
  text_content: '',
} as const;

export function joinText(blocks: readonly ContentBlock[], textOf: (b: ContentBlock) => string): string {
  return blocks.map(textOf).filter(Boolean).join(' ');
}

const proseOf = (b: ContentBlock): string => (b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : '');

// `row` names what the format records beyond a plain message, and wins over the values derived here.
export function messageRow(
  e: UserEvent | AssistantEvent,
  row: RowIdentity & Partial<CanonicalRow>,
): CanonicalRow {
  const msg = e.message as typeof e.message & { model?: string; usage?: MessageUsage };
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  return {
    ...eventIds(e),
    role: msg.role,
    type: e.type,
    model: msg.model || null,
    input_tokens: num(msg.usage?.input_tokens),
    output_tokens: num(msg.usage?.output_tokens),
    cache_read_tokens: num(msg.usage?.cache_read_input_tokens),
    cache_write_tokens: num(msg.usage?.cache_creation_input_tokens),
    tool_use_count: blocks.filter((b) => b.type === 'tool_use').length,
    tool_names: toolNamesCsv(blocks),
    tool_error_count: toolErrorCount(blocks),
    tool_error_text: toolErrorText(blocks),
    skill_names: skillNamesCsv(blocks),
    subagent_names: subagentNamesCsv(blocks),
    text_content: joinText(blocks, proseOf),
    scan_texts: messageTexts(msg.role, msg.content),
    ...row,
  };
}

export type UsageRow = RowIdentity &
  Pick<CanonicalRow, 'uuid' | 'ts' | 'model' | 'input_tokens' | 'output_tokens' | 'cache_read_tokens'> &
  Partial<CanonicalRow>;

// A billed call with no message a reader would see.
export function usageOnlyRow(row: UsageRow): CanonicalRow {
  return {
    ...NO_ACTIVITY,
    parent_uuid: null,
    role: 'assistant',
    type: 'assistant',
    usage_only: true,
    tool_error_count: null,
    tool_error_text: null,
    ...row,
  };
}

export const COMPACTION_ROW_TYPE = 'compaction';

export function compactionRow(
  e: { uuid: string; parentUuid: string | null; timestamp: string; summary?: string },
  identity: RowIdentity,
  meta: { trigger?: string; preTokens?: number; postTokens?: number } = {},
): CanonicalRow {
  return {
    ...NO_ACTIVITY,
    ...identity,
    ...eventIds(e),
    role: 'system',
    type: COMPACTION_ROW_TYPE,
    model: null,
    tool_error_count: null,
    tool_error_text: null,
    scan_texts: e.summary ? [{ place: 'other', strings: [e.summary] }] : [],
    compaction_trigger: meta.trigger ?? null,
    compaction_pre_tokens: meta.preTokens ?? null,
    compaction_post_tokens: meta.postTokens ?? null,
  };
}

const READ_OPTS = "format='newline_delimited', maximum_object_size=268435456, ignore_errors=true";

const defaultSql = (c: EventColumn): string => c.defaultSql ?? `CAST(NULL AS ${c.type})`;

export type EventExpressions = { [K in keyof EventRow]: string };

export function eventsSelectList(exprs: EventExpressions): string {
  const byName: Partial<Record<string, string>> = exprs;
  return PROJECTED_COLUMNS.map((c) => `${byName[c.name] ?? defaultSql(c)} AS ${c.name}`).join(',\n      ');
}

function cacheProjection(columns: readonly EventColumn[]): { selectList: string; columnsMap: string } {
  const expressions = Object.fromEntries(
    columns.map((c) => [c.name, c.defaultSql === null ? c.name : `COALESCE(${c.name}, ${c.defaultSql})`]),
  ) as unknown as EventExpressions;
  return {
    selectList: eventsSelectList(expressions),
    columnsMap: `columns={${columns.map((c) => `${c.name}:'${c.type}'`).join(', ')}}`,
  };
}

const WITH_SURFACE = cacheProjection(PROJECTED_COLUMNS);
const WITHOUT_SURFACE = cacheProjection(PROJECTED_COLUMNS.filter((c) => c.name !== 'entrypoint'));

/** `surface` is for an agent that declares it in its capabilities: its rows name their client in `entrypoint`. */
export function canonicalProjectionSql(cachePath: string, { surface = false } = {}): string {
  const { selectList, columnsMap } = surface ? WITH_SURFACE : WITHOUT_SURFACE;
  return `
    SELECT
      ${selectList}
    FROM read_ndjson(${sqlString(cachePath)}, ${READ_OPTS}, ${columnsMap})
    WHERE type IN ('user', 'assistant')`;
}

export function compactionsProjectionSql(cachePath: string): string {
  return `
      SELECT file_path, session_id, uuid, ts, COALESCE(is_sidechain, FALSE) AS is_sidechain,
             compaction_trigger AS trigger, compaction_pre_tokens AS pre_tokens,
             compaction_post_tokens AS post_tokens
      FROM read_ndjson(${sqlString(cachePath)}, ${READ_OPTS},
        columns={file_path:'VARCHAR', session_id:'VARCHAR', uuid:'VARCHAR', type:'VARCHAR',
                 ts:'TIMESTAMP', is_sidechain:'BOOLEAN', compaction_trigger:'VARCHAR',
                 compaction_pre_tokens:'BIGINT', compaction_post_tokens:'BIGINT'})
      WHERE type = '${COMPACTION_ROW_TYPE}' AND session_id IS NOT NULL`;
}

export function titlesProjectionSql(cachePath: string): string {
  return `
      SELECT session_id, last(title) AS title
      FROM read_ndjson(${sqlString(cachePath)}, ${READ_OPTS},
        columns={session_id:'VARCHAR', title:'VARCHAR'})
      WHERE session_id IS NOT NULL AND title IS NOT NULL AND title <> ''
      GROUP BY session_id`;
}
