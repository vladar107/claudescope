import { statSync } from 'node:fs';
import type { SubagentRun, SubagentSummary, ThreadItem } from '@claudescope/shared';
import { collectEditCalls } from '@claudescope/shared';
import type { AgentConnector } from '../../connectors/types.js';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { sessionFiles, type LoadSessionOptions } from './loader.js';
import {
  SUBAGENT_TOOL_NAMES,
  WORKFLOW_TOOL_NAME,
  assembleRun,
  assembleThread,
  buildSubagentRuns,
  linkSubagentRuns,
  type AssembleOptions,
  type AssembledRun,
} from './parser.js';
import { threadDigest } from './thread-digest.js';

type RunFacts = Pick<SubagentSummary, 'startedAt' | 'editedFiles' | 'version'>;

const HEADS_AT_ONCE = 16;

/** The version of a run that has a file of its own. Others get a digest, as their neighbours change the file too. */
export function fileVersion(path: string): string {
  try {
    const st = statSync(path);
    return `${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    return '';
  }
}

const editedFilesOf = (thread: ThreadItem[]): string[] => [...new Set(collectEditCalls(thread, []).map((c) => c.path))];

function factsOf(thread: ThreadItem[], version: string): RunFacts {
  return { startedAt: thread[0]?.timestamp, editedFiles: editedFilesOf(thread), version };
}

function toSummary({ thread: _, ...run }: SubagentRun, { startedAt, editedFiles, version }: RunFacts): SubagentSummary {
  return {
    ...run,
    ...(startedAt ? { startedAt } : {}),
    ...(editedFiles?.length ? { editedFiles } : {}),
    version,
  };
}

interface IndexedRun {
  version: string;
  messageCount: number;
  toolCallCount: number;
  totalTokens: number;
  editedFiles: string[];
  startedMs: number;
  promptMs: number;
}

// A turn is an assistant row, or a user row with more than tool results.
const IS_TURN = `(type = 'assistant' OR text_content <> '')`;

const names = (list: Iterable<string>): string => `[${[...list].map(sqlString).join(', ')}]`;

/** The totals of each file's run, for the runs that the index knows completely and that spawned no other. */
async function indexedRuns(sessionId: string): Promise<Map<string, IndexedRun>> {
  const id = sqlString(sessionId);
  const rows = await queryRows(
    await getConnection(),
    `
    WITH own AS (
      SELECT path, mtime_ms, size_bytes FROM files
      WHERE session_id = ${id} AND path NOT IN (SELECT file_path FROM shadowed_sessions)
    ),
    turns AS (
      SELECT e.file_path, e.uuid, e.type, e.ts, e.message_id, e.tool_use_count, e.text_content, e.output_tokens,
             string_split(e.tool_names, ',') AS tools,
             e.input_tokens + e.output_tokens + e.cache_read_tokens + e.cache_write_tokens AS tokens
      FROM events e JOIN own ON own.path = e.file_path
    ),
    totals AS (
      SELECT file_path,
             count(*) FILTER (WHERE ${IS_TURN}) AS messages,
             epoch_ms(min(ts) FILTER (WHERE ${IS_TURN})) AS started_ms,
             epoch_ms(min(ts) FILTER (WHERE type = 'user' AND trim(text_content) <> '')) AS prompt_ms,
             sum(tool_use_count) AS tools,
             sum(len(list_filter(tools, lambda t: t IN ('Edit', 'MultiEdit', 'Write')))) AS edit_calls,
             bool_or(list_has_any(tools, ${names([...SUBAGENT_TOOL_NAMES, WORKFLOW_TOOL_NAME])})) AS spawned
      FROM turns GROUP BY file_path
    ),
    -- One API call can span rows that each repeat its usage.
    usage AS (
      SELECT file_path, sum(tokens) AS tokens FROM (
        SELECT file_path, tokens FROM turns
        QUALIFY message_id IS NULL
          OR row_number() OVER (PARTITION BY file_path, message_id ORDER BY output_tokens DESC, ts, tokens) = 1
      ) GROUP BY file_path
    ),
    edits AS (
      SELECT t.file_path, count(DISTINCT (f.uuid, f.tool_use_id)) AS calls, list(DISTINCT f.file_path ORDER BY f.file_path) AS files
      FROM file_edits f JOIN turns t ON t.uuid = f.uuid
      WHERE f.session_id = ${id}
      GROUP BY t.file_path
    )
    SELECT own.path, own.mtime_ms, own.size_bytes, totals.messages, totals.tools, totals.started_ms, totals.prompt_ms,
           usage.tokens, to_json(edits.files) AS files
    FROM own
    JOIN totals ON totals.file_path = own.path
    JOIN usage ON usage.file_path = own.path
    LEFT JOIN edits ON edits.file_path = own.path
    WHERE NOT totals.spawned AND COALESCE(edits.calls, 0) >= totals.edit_calls
    `,
  );
  return new Map(
    rows.map((row) => {
      const r = readRow(row, 'subagent totals');
      return [
        r.str('path'),
        {
          version: `${r.num('mtime_ms')}:${r.num('size_bytes')}`,
          messageCount: r.num('messages'),
          toolCallCount: r.num('tools'),
          totalTokens: r.num('tokens'),
          editedFiles: JSON.parse(r.str('files', '[]')) as string[],
          startedMs: r.num('started_ms', -1),
          promptMs: r.num('prompt_ms', -1),
        },
      ];
    }),
  );
}

const timeOf = (turn: ThreadItem | undefined): number => Date.parse(turn?.timestamp ?? '');

export interface SessionPageThread {
  thread: ThreadItem[];
  subagents: SubagentSummary[];
}

async function summariesFromFiles(
  sessionId: string,
  connector: AgentConnector,
  files: { path: string; agentId?: string }[],
  opts: LoadSessionOptions,
  assemble: AssembleOptions,
): Promise<SessionPageThread> {
  const indexed = await indexedRuns(sessionId);
  const read = async (path: string): Promise<{ run: AssembledRun; facts: RunFacts }[]> => {
    const version = fileVersion(path);
    const known = indexed.get(path);
    if (known && known.version === version) {
      const { events, ...src } = await connector.subagentFiles!.readHead(path, opts.signal);
      const head = assembleThread(events);
      const startedAt = head[0]?.timestamp;
      // A run is in time order, and its file need not be.
      if (timeOf(head[0]) === known.startedMs && timeOf(head.at(-1)) === known.promptMs) {
        const { messageCount, toolCallCount, totalTokens, editedFiles } = known;
        return [{ run: { src, thread: [], messageCount, toolCallCount, totalTokens }, facts: { startedAt, editedFiles, version } }];
      }
    }
    // Only totals are kept, and each load would keep as many images as a whole session may.
    const { subagents } = await connector.loadSession(sessionId, [path], { ...opts, imageChars: 0 });
    return subagents.map((src) => {
      const run = assembleRun(src, assemble);
      return { run, facts: factsOf(run.thread, version) };
    });
  };

  const mainPaths = files.filter((f) => f.agentId === undefined).map((f) => f.path);
  const runPaths = files.filter((f) => f.agentId !== undefined).map((f) => f.path);
  const { mainEvents } = await connector.loadSession(sessionId, mainPaths, opts);
  const thread = assembleThread(mainEvents, assemble);
  const found: { run: AssembledRun; facts: RunFacts }[] = [];
  for (let i = 0; i < runPaths.length; i += HEADS_AT_ONCE) {
    opts.signal?.throwIfAborted();
    found.push(...(await Promise.all(runPaths.slice(i, i + HEADS_AT_ONCE).map(read))).flat());
  }
  const runs = linkSubagentRuns(thread, found.map((f) => f.run));
  return { thread, subagents: runs.map((run, i) => toSummary(run, found[i]!.facts)) };
}

/** The main thread, and what the page shows of each run before the reader opens it. */
export async function loadSessionPage(
  sessionId: string,
  opts: LoadSessionOptions,
  assemble: AssembleOptions,
): Promise<SessionPageThread> {
  const { connector, paths } = await sessionFiles(sessionId);
  if (paths.length === 0) return { thread: [], subagents: [] };
  if (connector.subagentFiles) {
    const { agentIdOf } = connector.subagentFiles;
    const files = [...paths].sort().map((path) => ({ path, agentId: agentIdOf(sessionId, path) }));
    return summariesFromFiles(sessionId, connector, files, opts, assemble);
  }
  const { mainEvents, subagents } = await connector.loadSession(sessionId, paths, opts);
  const thread = assembleThread(mainEvents, assemble);
  const runs = buildSubagentRuns(thread, subagents, assemble);
  const summaries: SubagentSummary[] = [];
  for (const run of runs) {
    summaries.push(toSummary(run, factsOf(run.thread, await threadDigest(run.thread, opts.signal))));
  }
  return { thread, subagents: summaries };
}
