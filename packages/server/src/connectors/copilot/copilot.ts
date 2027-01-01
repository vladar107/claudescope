import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { copilotHome, copilotSessionsDir } from '../../settings.js';
import type { LoadSessionOptions, SessionData, SubagentSource } from '../../data/sessions/loader.js';
import type {
  AgentConnector,
  AuxProjections,
  DiscoveredFile,
  ReportUnreadable,
  SourceRoot,
  SyncFiles,
} from '../types.js';
import { NO_SHARED_FILES, isFileWithin } from '../sync-files.js';
import { canonicalProjectionSql, compactionsProjectionSql, titlesProjectionSql } from '../canonical.js';
import { sqlString } from '../../db/duckdb.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { readEach } from '../read-each.js';
import { assertReadable, listDir, statSource } from '../source-files.js';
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
import { copilotProjectSubagents, copilotSubagents } from './subagents.js';
import {
  copilotHookEntries,
  copilotMcpServers,
  copilotPlugins,
  copilotProjectHooks,
  copilotProjectPlugins,
} from './extensions.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';
import { projectMcpJson, projectSkillsIn } from '../project-extensions.js';

const cache = ndjsonCache('copilot');

function discover(root: SourceRoot, unreadable?: ReportUnreadable): DiscoveredFile[] {
  const sessionsDir = root.path;
  const out: DiscoveredFile[] = [];
  for (const dir of listDir(sessionsDir, unreadable)) {
    if (!dir.isDirectory()) continue;
    const full = join(sessionsDir, dir.name, 'events.jsonl');
    const st = statSource(full, unreadable);
    if (st) out.push({ path: full, ...st });
  }
  return out;
}

async function prepare(filePath: string): Promise<void> {
  assertReadable(join(dirname(filePath), 'workspace.yaml'));
  const session = parseCopilotSession(filePath);
  const rows = session ? toCanonicalRows(session, filePath) : null;
  cache.write(filePath, rows);
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath));
}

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
  opts: LoadSessionOptions = {},
): Promise<SessionData> {
  const resolveImages = opts.resolveImages ?? true;
  const sessions = (await readEach(paths, opts.signal, (p) => parseCopilotSession(p, { resolveImages })))
    .filter((s): s is CopilotSession => s !== null);
  const mainEvents = sessions.flatMap((s) => s.events);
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
  const endedAt = sessions
    .map((s) => s.endedAt)
    .filter((t): t is string => t !== undefined)
    .sort()
    .pop();
  return { mainEvents, subagents, ...(endedAt ? { endedAt } : {}) };
}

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
  indexRevision: 3,
  get sourceDir() {
    return copilotSessionsDir();
  },
  roots: () => [{ name: 'session-state', path: copilotSessionsDir() }],
  discover,
  prepare,
  eventsProjectionSql,
  auxProjections,
  secretScan: cache.secretScan,
  loadSession,
  sync,
  globalMemory: copilotGlobalMemory,
  skills: copilotSkills,
  projectSkills: (dir) => projectSkillsIn(dir, ['.github/skills', '.agents/skills', '.claude/skills']),
  subagents: copilotSubagents,
  projectSubagents: copilotProjectSubagents,
  mcpServers: copilotMcpServers,
  projectMcpServers: (dir) => projectMcpJson(dir, ['.mcp.json', '.github/mcp.json']),
  mcpToolPrefix,
  refusalKindSql: copilotRefusalKindSql,
  hooks: copilotHookEntries,
  projectHooks: copilotProjectHooks,
  plugins: copilotPlugins,
  projectPlugins: copilotProjectPlugins,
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
