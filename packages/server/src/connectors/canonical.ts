import { sqlString } from '../db/duckdb.js';

export const CANONICAL_COLUMNS = {
  file_path: 'VARCHAR',
  session_id: 'VARCHAR',
  uuid: 'VARCHAR',
  parent_uuid: 'VARCHAR',
  role: 'VARCHAR',
  type: 'VARCHAR',
  ts: 'TIMESTAMP',
  cwd: 'VARCHAR',
  git_branch: 'VARCHAR',
  model: 'VARCHAR',
  provider: 'VARCHAR',
  pricing_model: 'VARCHAR',
  input_tokens: 'BIGINT',
  output_tokens: 'BIGINT',
  cache_read_tokens: 'BIGINT',
  cache_write_tokens: 'BIGINT',
  cache_write_1h_tokens: 'BIGINT',
  service_tier: 'VARCHAR',
  speed: 'VARCHAR',
  is_sidechain: 'BOOLEAN',
  usage_only: 'BOOLEAN',
  tool_use_count: 'INTEGER',
  tool_names: 'VARCHAR',
  tool_error_count: 'INTEGER',
  tool_error_text: 'VARCHAR',
  skill_names: 'VARCHAR',
  subagent_names: 'VARCHAR',
  text_content: 'VARCHAR',
  nested_tool_names: 'VARCHAR',
} as const;

export interface CanonicalRow {
  file_path: string;
  session_id: string;
  uuid: string;
  parent_uuid: string | null;
  role: string;
  type: string;
  ts: string;
  cwd: string;
  git_branch: string | null;
  model: string | null;
  provider?: string | null;
  pricing_model?: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  service_tier: string | null;
  speed: string | null;
  is_sidechain: boolean;
  usage_only?: boolean;
  tool_use_count: number;
  tool_names: string;
  tool_error_count: number | null;
  tool_error_text: string | null;
  skill_names: string;
  subagent_names: string;
  text_content: string;
  nested_tool_names?: string;
  message_id?: string | null;
  forked_from_session_id?: string | null;
  title?: string;
  compaction_trigger?: string | null;
  compaction_pre_tokens?: number | null;
  compaction_post_tokens?: number | null;
}

export const COMPACTION_ROW_TYPE = 'compaction';

export function compactionRow(
  base: Pick<CanonicalRow, 'file_path' | 'session_id' | 'uuid' | 'parent_uuid' | 'ts' | 'cwd' | 'is_sidechain'>,
  meta: { trigger?: string; preTokens?: number; postTokens?: number } = {},
): CanonicalRow {
  return {
    ...base,
    role: 'system',
    type: COMPACTION_ROW_TYPE,
    git_branch: null,
    model: null,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cache_write_1h_tokens: 0,
    service_tier: null,
    speed: null,
    tool_use_count: 0,
    tool_names: '',
    tool_error_count: null,
    tool_error_text: null,
    skill_names: '',
    subagent_names: '',
    text_content: '',
    compaction_trigger: meta.trigger ?? null,
    compaction_pre_tokens: meta.preTokens ?? null,
    compaction_post_tokens: meta.postTokens ?? null,
  };
}

const READ_OPTS = "format='newline_delimited', maximum_object_size=268435456, ignore_errors=true";

const DEDUP_COLUMNS = { message_id: 'VARCHAR', forked_from_session_id: 'VARCHAR' } as const;

type CacheColumn = keyof typeof CANONICAL_COLUMNS | keyof typeof DEDUP_COLUMNS;
const CACHE_COLUMNS: Record<CacheColumn, string> = { ...CANONICAL_COLUMNS, ...DEDUP_COLUMNS };

function columnsMap(names: readonly CacheColumn[]): string {
  const entries = names.map((n) => `${n}:'${CACHE_COLUMNS[n]}'`);
  return `columns={${entries.join(', ')}}`;
}

export function canonicalProjectionSql(
  cachePath: string,
  opts: { provider: boolean; dedup?: boolean },
): string {
  const names = [
    ...(Object.keys(CANONICAL_COLUMNS) as CacheColumn[]).filter((n) => n !== 'provider' || opts.provider),
    ...(opts.dedup ? (Object.keys(DEDUP_COLUMNS) as CacheColumn[]) : []),
  ];
  const dedupSql = opts.dedup
    ? 'message_id, forked_from_session_id'
    : 'CAST(NULL AS VARCHAR) AS message_id, CAST(NULL AS VARCHAR) AS forked_from_session_id';
  const selected = Object.keys(CANONICAL_COLUMNS).map((n) => {
    if (n === 'provider' && !opts.provider) return 'CAST(NULL AS VARCHAR) AS provider';
    if (n === 'usage_only') return 'COALESCE(usage_only, FALSE) AS usage_only';
    if (n === 'nested_tool_names') return "COALESCE(nested_tool_names, '') AS nested_tool_names";
    return n;
  });
  return `
    SELECT
      ${selected.join(', ')},
      ${dedupSql},
      CAST(NULL AS VARCHAR) AS entrypoint
    FROM read_ndjson(${sqlString(cachePath)}, ${READ_OPTS}, ${columnsMap(names)})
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
