import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { codexHome, codexSessionsDir } from '../../settings.js';
import type { LoadSessionOptions, SessionData, SubagentSource } from '../../data/sessions/loader.js';
import type {
  AgentConnector,
  AuxProjections,
  DiscoveredFile,
  ReportUnreadable,
  SourceRoot,
  SyncFiles,
} from '../types.js';
import { listDir } from '../source-files.js';
import { filterJsonlEntries, isFileWithin, segmentsUnder } from '../sync-files.js';
import { canonicalProjectionSql, compactionsProjectionSql, titlesProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { readEach } from '../read-each.js';
import { mcpToolPrefix } from '../tool-names.js';
import { codexGlobalMemory } from './memory.js';
import {
  listRollouts,
  nameMark,
  parseGuardianRollout,
  parseRollout,
  toCanonicalRows,
  type CodexSession,
} from './normalize.js';
import {
  codexHooks,
  codexMcpServers,
  codexPlugins,
  codexProjectHooks,
  codexProjectPlugins,
} from './extensions.js';
import { codexInterAgentSignals } from './inter-agent.js';
import { codexOutsideProjectSql } from './client.js';
import { codexRefusalKindSql } from './refusals.js';
import {
  archiveDirOf,
  compressedRollout,
  isArchivedRollout,
  rolloutName,
  sessionIdFromPath,
  statRollout,
  storedRollout,
  unarchivedPath,
} from './rollout-file.js';
import { readSessionNames, sessionIndexPath, syncedIndexPath } from './session-names.js';
import { codexSkills } from './skills.js';
import { codexProjectSubagents, codexSubagents } from './subagents.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';
import { projectMcpKey, projectSkillsIn } from '../project-extensions.js';

const cache = ndjsonCache('codex');

function discover(root: SourceRoot, unreadable?: ReportUnreadable): DiscoveredFile[] {
  const names = readSessionNames(root.path);
  return listRollouts(root.path, unreadable).map((f) => {
    const mark = nameMark(f.path, names);
    return { path: f.path, mtimeMs: f.mtimeMs + mark.ms, size: f.size + mark.bytes };
  });
}

async function prepare(filePath: string): Promise<void> {
  const session = parseRollout(filePath);
  const rows = session ? toCanonicalRows(session, filePath) : parseGuardianRollout(filePath);
  cache.write(filePath, rows);
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath), { surface: true });
}

function auxProjections(filePath: string): AuxProjections {
  return {
    titles: titlesProjectionSql(cache.path(filePath)),
    compactions: compactionsProjectionSql(cache.path(filePath)),
  };
}

function fallbackTitleCandidateSql(sourceExpr: string, textExpr: string): string {
  const remainder = `substring(${sourceExpr}, strpos(${sourceExpr}, '</INSTRUCTIONS>') + length('</INSTRUCTIONS>'))`;
  const trimmed = `ltrim(${remainder}, chr(9) || chr(10) || chr(13) || ' ')`;
  const afterEnvironment = (expr: string) =>
    `substring(${expr}, strpos(${expr}, '</environment_context>') + length('</environment_context>'))`;
  return `
    CASE
      WHEN regexp_matches(
             ${sourceExpr},
             '^# AGENTS\\.md instructions(?: for [^\\r\\n]+)?\\r?\\n[\\t\\r\\n ]*<INSTRUCTIONS>'
           )
        AND strpos(${sourceExpr}, '<INSTRUCTIONS>') > 0
        AND strpos(${sourceExpr}, '</INSTRUCTIONS>') > strpos(${sourceExpr}, '<INSTRUCTIONS>')
      THEN
        CASE
          WHEN starts_with(${trimmed}, '<environment_context>') THEN
            CASE
              WHEN strpos(${trimmed}, '</environment_context>') > length('<environment_context>')
              THEN ${afterEnvironment(trimmed)}
              ELSE ${textExpr}
            END
          ELSE ${remainder}
        END
      WHEN starts_with(${sourceExpr}, '<environment_context>')
        AND strpos(${sourceExpr}, '</environment_context>') > length('<environment_context>')
      THEN ${afterEnvironment(sourceExpr)}
      ELSE ${textExpr}
    END`;
}

async function loadSession(
  sessionId: string,
  paths: string[],
  opts: LoadSessionOptions = {},
): Promise<SessionData> {
  const sessions = (await readEach(paths, opts.signal, (p) => parseRollout(p)))
    .filter((s): s is CodexSession => s !== null);
  const main = sessions.find((s) => s.sessionId === sessionId);
  const ordered = main ? [main, ...sessions.filter((s) => s !== main)] : sessions;
  const spawned = new Map<string, { description: string; agentType: string; toolUseId: string }>();
  for (const s of ordered) {
    for (const [key, meta] of s.spawnedAgents) if (!spawned.has(key)) spawned.set(key, meta);
  }
  const childIds = new Set(sessions.filter((s) => s !== main).map((s) => s.sessionId));
  const subagents: SubagentSource[] = [];
  for (const s of sessions) {
    if (s === main) continue;
    const meta = (s.agentPath ? spawned.get(s.agentPath) : undefined) ?? spawned.get(s.sessionId);
    const parentAgentId =
      s.parentThreadId && childIds.has(s.parentThreadId) ? s.parentThreadId : undefined;
    subagents.push({
      agentId: s.sessionId,
      agentType: meta?.agentType ?? s.agentRole ?? '',
      description: meta?.description ?? s.agentPath ?? '',
      toolUseId: meta?.toolUseId,
      ...(parentAgentId ? { parentAgentId } : {}),
      events: s.events,
      copiedUuids: s.copiedUuids,
    });
  }
  const mainEvents = main?.events ?? [];
  if (mainEvents.length === 0 && subagents.length > 0) {
    const copiedUuids = new Set(subagents.flatMap((s) => [...(s.copiedUuids ?? [])]));
    return { mainEvents: subagents.flatMap((s) => s.events), copiedUuids, subagents: [] };
  }
  return { mainEvents, subagents };
}

const sync: SyncFiles = {
  companions: () => [],
  sharedPaths: (root) => [syncedIndexPath(root.path)],
  sharedFiles: (root) =>
    isFileWithin(dirname(root.path), sessionIndexPath(root.path)) ? [syncedIndexPath(root.path)] : [],
  madeShared: (sharedPath, root) => {
    const from = sessionIndexPath(root.path);
    return sharedPath === syncedIndexPath(root.path) ? { from, text: () => readFileSync(from, 'utf8') } : null;
  },
  filterShared(sharedPath, content, selected, root) {
    if (sharedPath !== syncedIndexPath(root.path)) return '';
    const ids = new Set(selected.filter((p) => segmentsUnder(root.path, p)).map(sessionIdFromPath));
    return filterJsonlEntries(content, (e) => typeof e.id === 'string' && ids.has(e.id));
  },
};

function isArchived(sessionId: string): boolean {
  const sessionsDir = codexSessionsDir();
  return listDir(archiveDirOf(sessionsDir)).some((entry) => {
    const name = rolloutName(entry.name);
    if (name === null || sessionIdFromPath(name) !== sessionId) return false;
    const path = unarchivedPath(sessionsDir, name);
    return path !== null && isArchivedRollout(path);
  });
}

export const codexConnector: AgentConnector = {
  id: 'codex',
  label: 'Codex',
  indexRevision: 5,
  get sourceDir() {
    return codexSessionsDir();
  },
  roots: () => [{ name: 'sessions', path: codexSessionsDir() }],
  discover,
  statFile: (path) => statRollout(path),
  storedPath: storedRollout,
  compressedFile: compressedRollout,
  prepare,
  eventsProjectionSql,
  auxProjections,
  secretScan: cache.secretScan,
  fallbackTitleCandidateSql,
  interAgentSignals: codexInterAgentSignals,
  loadSession,
  fixedEditCalls: true,
  sync,
  globalMemory: codexGlobalMemory,
  skills: codexSkills,
  projectSkills: (dir) => projectSkillsIn(dir, ['.agents/skills']),
  subagents: codexSubagents,
  projectSubagents: codexProjectSubagents,
  mcpServers: codexMcpServers,
  projectMcpServers: (dir) => projectMcpKey(dir, ['.codex/config.toml'], 'mcp_servers'),
  mcpToolPrefix,
  refusalKindSql: codexRefusalKindSql,
  injectedTurnSql: (textExpr) => `starts_with(ltrim(${textExpr}), '# AGENTS.md instructions')`,
  outsideProjectSql: codexOutsideProjectSql,
  hooks: codexHooks,
  projectHooks: codexProjectHooks,
  plugins: codexPlugins,
  projectPlugins: codexProjectPlugins,
  harnessConfig: () => [
    g('instructions', join(codexHome(), 'AGENTS.md')),
    p('instructions', 'AGENTS.md'),
    g('settings', join(codexHome(), 'config.toml'), 'approval_policy, sandbox_mode'),
    g('hooks', join(codexHome(), 'hooks.json')),
    g('skills', join(codexHome(), 'skills')),
    g('subagents', join(codexHome(), 'agents')),
    g('mcp', join(codexHome(), 'config.toml'), 'mcp_servers'),
  ],
  resumeSpec: (id) => ({
    resumeArgv: ['codex', 'resume', id],
    forkArgv: ['codex', 'fork', id],
    // Codex refuses to resume or fork an archived session.
    ...(isArchived(id) ? { beforeArgv: ['codex', 'unarchive', id] } : {}),
  }),
};
