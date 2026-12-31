import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { opencodeConfigDir, opencodeDataDir, opencodeDbPath } from '../../settings.js';
import type { LoadSessionOptions, SessionData, SubagentSource } from '../../data/sessions/loader.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, SourceRoot } from '../types.js';
import { canonicalProjectionSql, titlesProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { readEach } from '../read-each.js';
import { listSessions, readSession, statSession } from './db.js';
import { buildEvents, taskSpawns, toCanonicalRows } from './normalize.js';
import { opencodeSkills } from './skills.js';
import { opencodeProjectSubagents, opencodeSubagents } from './subagents.js';
import {
  opencodeMcpServers,
  opencodeMcpToolPrefix,
  opencodePlugins,
  opencodeProjectMcpServers,
  opencodeProjectPlugins,
  opencodeRefusalKindSql,
} from './extensions.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';
import { projectSkillsIn } from '../project-extensions.js';

const cache = ndjsonCache('opencode');

function parseKey(filePath: string): { dbPath: string; sessionId: string } {
  const i = filePath.indexOf('#');
  return i === -1
    ? { dbPath: filePath, sessionId: '' }
    : { dbPath: filePath.slice(0, i), sessionId: filePath.slice(i + 1) };
}

function discover(root: SourceRoot): DiscoveredFile[] {
  const dbPath = root.path;
  return listSessions(dbPath).map((s) => ({
    path: `${dbPath}#${s.id}`,
    mtimeMs: s.mtimeMs,
    size: s.size,
  }));
}

async function prepare(filePath: string): Promise<void> {
  const { dbPath, sessionId } = parseKey(filePath);
  const session = readSession(dbPath, sessionId);
  const rows = session ? toCanonicalRows(session, filePath) : null;
  cache.write(filePath, rows);
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath));
}

function auxProjections(filePath: string): AuxProjections {
  if (!existsSync(cache.path(filePath))) return {};
  return { titles: titlesProjectionSql(cache.path(filePath)) };
}

async function loadSession(
  sessionId: string,
  paths: string[],
  opts: LoadSessionOptions = {},
): Promise<SessionData> {
  const read = (p: string) => {
    const { dbPath, sessionId: id } = parseKey(p);
    return readSession(dbPath, id);
  };
  const sessions = (await readEach([...paths].sort(), opts.signal, read))
    .filter((s): s is NonNullable<typeof s> => s != null);

  const main = sessions.filter((s) => s.id === sessionId);
  const mainEvents = main.flatMap(buildEvents);
  const spawns = new Map(sessions.flatMap((s) => [...taskSpawns(s)]));
  const subagents: SubagentSource[] = sessions
    .filter((s) => s.id !== sessionId)
    .map((s) => ({
      agentId: s.id,
      agentType: spawns.get(s.id)?.agentType ?? '',
      description: spawns.get(s.id)?.description || s.title,
      ...(s.parentId && s.parentId !== sessionId ? { parentAgentId: s.parentId } : {}),
      events: buildEvents(s),
    }));

  if (mainEvents.length === 0 && subagents.length > 0) {
    return { mainEvents: subagents.flatMap((s) => s.events), subagents: [] };
  }
  return { mainEvents, subagents };
}

export const opencodeConnector: AgentConnector = {
  id: 'opencode',
  label: 'opencode',
  indexRevision: 1,
  get sourceDir() {
    return opencodeDataDir();
  },
  roots: () => [{ name: 'db', path: opencodeDbPath() }],
  discover,
  prepare,
  eventsProjectionSql,
  auxProjections,
  secretScan: cache.secretScan,
  loadSession,
  skills: opencodeSkills,
  projectSkills: (dir) =>
    projectSkillsIn(dir, ['.opencode/skills', '.opencode/skill', '.claude/skills', '.agents/skills']),
  subagents: opencodeSubagents,
  projectSubagents: opencodeProjectSubagents,
  mcpServers: opencodeMcpServers,
  projectMcpServers: opencodeProjectMcpServers,
  mcpToolPrefix: opencodeMcpToolPrefix,
  refusalKindSql: opencodeRefusalKindSql,
  plugins: opencodePlugins,
  projectPlugins: opencodeProjectPlugins,
  statFile: (filePath) => {
    const { dbPath, sessionId } = parseKey(filePath);
    return sessionId ? statSession(dbPath, sessionId) : null;
  },
  harnessConfig: () => [
    g('instructions', join(opencodeConfigDir(), 'AGENTS.md')),
    p('instructions', 'AGENTS.md'),
    g('settings', join(opencodeConfigDir(), 'opencode.json'), 'permission'),
    p('settings', 'opencode.json', 'permission'),
    g('skills', join(opencodeConfigDir(), 'skills')),
    g('subagents', join(opencodeConfigDir(), 'agents')),
    g('mcp', join(opencodeConfigDir(), 'opencode.json'), 'mcp'),
  ],
  resumeSpec: (id) => ({
    resumeArgv: ['opencode', '--session', id],
    forkArgv: ['opencode', '--session', id, '--fork'],
  }),
};
