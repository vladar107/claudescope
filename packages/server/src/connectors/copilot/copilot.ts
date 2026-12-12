/**
 * GitHub Copilot CLI connector.
 *
 * Source layout: `~/.copilot/session-state/<uuid>/events.jsonl` (one event-sourced
 * stream per session) plus a sibling `workspace.yaml` (title/cwd/branch) and an
 * optional `files/` attachment dir. Like Codex/Junie/pi, the stream can't be
 * projected per-row by DuckDB, so `prepare()` normalizes a session to canonical
 * NDJSON (in TS, via {@link parseCopilotSession}/{@link toCanonicalRows}) and
 * `eventsProjectionSql` reads that 1:1 — the indexer/FTS/cost stay native.
 *
 * Global memory is the user-authored `~/.copilot/copilot-instructions.md`
 * ({@link copilotGlobalMemory}); there is no cross-session per-project store.
 *
 * STRICTLY READ-ONLY with respect to ~/.copilot — files are only ever read.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { copilotHome, copilotSessionsDir } from '../../settings.js';
import type { SessionData, SubagentSource } from '../../data/session-loader.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, SourceRoot, SyncFiles } from '../types.js';
import { NO_SHARED_FILES, isFileWithin } from '../sync-files.js';
import { canonicalProjectionSql, compactionsProjectionSql, titlesProjectionSql } from '../canonical.js';
import { sqlString } from '../../db/duckdb.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { mcpToolPrefix } from '../tool-names.js';
import {
  attachmentImagePaths,
  COPILOT_DENIED_TEXTS,
  parseCopilotSession,
  toCanonicalRows,
  type CopilotSession,
} from './normalize.js';
import { copilotGlobalMemory } from './memory.js';
import { copilotSkills } from './skills.js';
import { copilotSubagents } from './subagents.js';
import { copilotHookEntries, copilotMcpServers, copilotPlugins } from './extensions.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';

const cache = ndjsonCache('copilot');

/** Collect every `<uuid>/events.jsonl` under the Copilot session-state dir. */
function discover(root: SourceRoot): DiscoveredFile[] {
  const sessionsDir = root.path;
  const out: DiscoveredFile[] = [];
  let dirs: import('node:fs').Dirent[];
  try {
    dirs = readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return out; // no Copilot install
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const full = join(sessionsDir, dir.name, 'events.jsonl');
    try {
      const st = statSync(full);
      out.push({ path: full, mtimeMs: Math.floor(st.mtimeMs), size: st.size });
    } catch {
      /* a session-state dir without an events.jsonl yet; ignore */
    }
  }
  return out;
}

/** Normalize a session to canonical NDJSON the projection will read. */
async function prepare(filePath: string): Promise<void> {
  const session = parseCopilotSession(filePath);
  const rows = session ? toCanonicalRows(session, filePath) : [];
  cache.write(filePath, rows);
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath), { provider: false });
}

/** Copilot carries a real session title (workspace.yaml `name`), threaded through
 *  the cache NDJSON alongside its compaction markers; the first-user-message
 *  fallback applies when the title is empty. */
function auxProjections(filePath: string): AuxProjections {
  if (!existsSync(cache.path(filePath))) return {};
  return {
    titles: titlesProjectionSql(cache.path(filePath)),
    compactions: compactionsProjectionSql(cache.path(filePath)),
  };
}

async function loadSession(
  _sessionId: string,
  paths: string[],
  opts: { resolveImages?: boolean } = {},
): Promise<SessionData> {
  // resolveImages: pull saved-attachment bytes off disk for the detail view.
  const sessions = paths
    .map((p) => parseCopilotSession(p, { resolveImages: opts.resolveImages ?? true }))
    .filter((s): s is CopilotSession => s !== null);
  const mainEvents = sessions.flatMap((s) => s.events);
  // Inline subagent runs, segmented out by the normalizer. `agentId` IS the
  // spawning `task` toolCallId — the exact id of its canonical `Task` block —
  // and `parentAgentId` names the run that made the call when a subagent
  // spawned this one.
  const subagents: SubagentSource[] = sessions.flatMap((s) =>
    s.subagents.map((sub) => ({
      agentId: sub.agentId,
      agentType: sub.agentType,
      description: sub.description,
      toolUseId: sub.agentId,
      ...(sub.parentAgentId ? { parentAgentId: sub.parentAgentId } : {}),
      events: sub.events,
    })),
  );
  // A session spread over several files ended only if its last end marker is.
  const endedAt = sessions
    .map((s) => s.endedAt)
    .filter((t): t is string => t !== undefined)
    .sort()
    .pop();
  return { mainEvents, subagents, ...(endedAt ? { endedAt } : {}) };
}

/**
 * A session's `workspace.yaml` (title) and the saved screenshots its
 * `user.message` attachments name under `files/` — never the rest of `files/`,
 * which also holds session-scoped memory. Copilot keeps no cross-project file
 * that indexing reads.
 */
const sync: SyncFiles = {
  companions(eventsPath) {
    const sessionDir = dirname(eventsPath);
    const filesDir = join(sessionDir, 'files');
    const workspace = join(sessionDir, 'workspace.yaml');
    return [
      ...(isFileWithin(sessionDir, workspace) ? [workspace] : []),
      ...attachmentImagePaths(eventsPath).filter((p) => isFileWithin(filesDir, p)),
    ];
  },
  ...NO_SHARED_FILES,
};

/** Maps each projected denial text (`COPILOT_DENIED_TEXTS`) back to its refusal kind. */
function copilotRefusalKindSql(textExpr: string): string {
  const t = `ltrim(${textExpr})`;
  const known = Object.entries(COPILOT_DENIED_TEXTS)
    .map(([kind, text]) => `WHEN starts_with(${t}, ${sqlString(text)}) THEN ${sqlString(kind)}`)
    .join('\n    ');
  return `CASE
    ${known}
    WHEN starts_with(${t}, 'Permission denied (denied-') THEN 'permission'
  END`;
}

export const copilotConnector: AgentConnector = {
  id: 'copilot',
  label: 'GitHub Copilot CLI',
  // Resolved per access so a settings.json change applies without a restart.
  get sourceDir() {
    return copilotSessionsDir();
  },
  roots: () => [{ name: 'session-state', path: copilotSessionsDir() }],
  discover,
  prepare,
  eventsProjectionSql,
  auxProjections,
  loadSession,
  sync,
  globalMemory: copilotGlobalMemory,
  skills: copilotSkills,
  subagents: copilotSubagents,
  mcpServers: copilotMcpServers,
  mcpToolPrefix,
  // The projected denial can't tell the user's "no" from a rule's.
  refusalKindSql: copilotRefusalKindSql,
  hooks: copilotHookEntries,
  plugins: copilotPlugins,
  // Copilot CLI has no command-line fork (only an in-session `/fork`), so resume only.
  harnessConfig: () => [
    g('instructions', join(copilotHome(), 'copilot-instructions.md')),
    p('instructions', '.github/copilot-instructions.md'),
    g('settings', join(copilotHome(), 'permissions-config.json'), 'tool_approvals'),
    g('hooks', join(copilotHome(), 'hooks')),
    p('hooks', '.github/hooks'),
    g('skills', join(copilotHome(), 'skills')),
    g('subagents', join(copilotHome(), 'agents')),
    g('mcp', join(copilotHome(), 'mcp-config.json')),
  ],
  resumeSpec: (id) => ({ resumeArgv: ['copilot', '--resume', id] }),
};
