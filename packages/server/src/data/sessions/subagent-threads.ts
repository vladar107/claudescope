import type { SubagentThread } from '@claudescope/shared';
import { findTurnIndex } from '@claudescope/shared';
import type { AgentConnector } from '../../connectors/types.js';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { counterpartOf, syncedRoots } from '../kept/select.js';
import { sessionFiles } from './loader.js';
import { assembleThread, type AssembleOptions } from './parser.js';
import { fileVersion } from './subagent-summaries.js';
import { threadDigest } from './thread-digest.js';

export interface WantedRuns {
  ids?: string[];
  /** The uuid of a turn, or of a message that holds a turn's tool results. */
  turn?: string;
}

async function filesWithTurn(sessionId: string, uuid: string): Promise<Set<string>> {
  const rows = await queryRows(
    await getConnection(),
    `SELECT DISTINCT file_path FROM events WHERE session_id = ${sqlString(sessionId)} AND uuid = ${sqlString(uuid)}`,
  );
  return new Set(rows.map((r) => String(r.file_path)));
}

async function pathsToRead(
  sessionId: string,
  paths: string[],
  connector: AgentConnector,
  { ids, turn }: WantedRuns,
): Promise<string[]> {
  const { agentIdOf } = connector.subagentFiles!;
  const runPaths = paths.filter((p) => agentIdOf(sessionId, p) !== undefined);
  if (ids) return runPaths.filter((p) => ids.includes(agentIdOf(sessionId, p)!));
  if (turn === undefined) return runPaths;
  const indexed = [...(await filesWithTurn(sessionId, turn))];
  // The links can be read already while the index still names the originals.
  const holding = new Set([...indexed, ...indexed.map((path) => counterpartOf(connector, syncedRoots(), path))]);
  // The index does not have a turn that was just written.
  return holding.size > 0 ? runPaths.filter((p) => holding.has(p)) : runPaths;
}

export async function loadSubagentThreads(
  sessionId: string,
  wanted: WantedRuns,
  signal: AbortSignal,
  assemble: AssembleOptions,
): Promise<SubagentThread[]> {
  const { connector, paths } = await sessionFiles(sessionId);
  const { ids, turn } = wanted;
  // Each file is a load of its own, and would keep as many images as a whole session may.
  const opts = { imageChars: 0, signal };
  const threads: SubagentThread[] = [];
  const add = (agentId: string, thread: SubagentThread['thread'], version: string): void => {
    if (ids && !ids.includes(agentId)) return;
    if (turn !== undefined && findTurnIndex(thread, turn) < 0) return;
    threads.push({ agentId, version, thread });
  };

  if (connector.subagentFiles) {
    for (const path of await pathsToRead(sessionId, paths, connector, wanted)) {
      // Taken before the read: a line added meanwhile then makes the thread look old, never new.
      const version = fileVersion(path);
      const { subagents } = await connector.loadSession(sessionId, [path], opts);
      for (const { agentId, events } of subagents) add(agentId, assembleThread(events, assemble), version);
    }
    return threads;
  }
  if (paths.length === 0) return threads;
  const { subagents } = await connector.loadSession(sessionId, paths, opts);
  for (const { agentId, events } of subagents) {
    const thread = assembleThread(events, assemble);
    add(agentId, thread, await threadDigest(thread, signal));
  }
  return threads;
}
