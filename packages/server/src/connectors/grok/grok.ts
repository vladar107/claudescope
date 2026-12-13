import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { grokHome, grokSessionsDir } from '../../settings.js';
import type { SessionData, SubagentSource } from '../../data/session-loader.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, SourceRoot, SyncFiles } from '../types.js';
import { NO_SHARED_FILES, isFileWithin } from '../sync-files.js';
import { canonicalProjectionSql, titlesProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { parentSessionDirOf, parseGrokSession, subagentMetas, toCanonicalRows } from './normalize.js';
import { grokSkills } from './skills.js';
import { grokHookEntries, grokMcpServers, grokPlugins } from './extensions.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';

const cache = ndjsonCache('grok');

function foldedStat(chatPath: string): Pick<DiscoveredFile, 'mtimeMs' | 'size'> | null {
  const sessionDir = dirname(chatPath);
  let mtimeMs = 0;
  let size = 0;
  try {
    const st = statSync(chatPath);
    mtimeMs = Math.floor(st.mtimeMs);
    size = st.size;
  } catch {
    return null;
  }
  for (const sibling of ['updates.jsonl', 'summary.json']) {
    try {
      const st = statSync(join(sessionDir, sibling));
      mtimeMs = Math.max(mtimeMs, Math.floor(st.mtimeMs));
      size += st.size;
    } catch {}
  }
  return { mtimeMs, size };
}

function discover(root: SourceRoot): DiscoveredFile[] {
  const sessionsDir = root.path;
  const out: DiscoveredFile[] = [];
  let cwdDirs: import('node:fs').Dirent[];
  try {
    cwdDirs = readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const cwdDir of cwdDirs) {
    if (!cwdDir.isDirectory()) continue;
    let sessionDirs: import('node:fs').Dirent[];
    try {
      sessionDirs = readdirSync(join(sessionsDir, cwdDir.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue;
      const chatPath = join(sessionsDir, cwdDir.name, sessionDir.name, 'chat_history.jsonl');
      const st = foldedStat(chatPath);
      if (st) out.push({ path: chatPath, ...st });
    }
  }
  return out;
}

async function prepare(filePath: string): Promise<void> {
  const session = parseGrokSession(filePath);
  const rows = session ? toCanonicalRows(session, filePath) : [];
  cache.write(filePath, rows);
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath), { provider: false });
}

function auxProjections(filePath: string): AuxProjections {
  if (!existsSync(cache.path(filePath))) return {};
  return { titles: titlesProjectionSql(cache.path(filePath)) };
}

async function loadSession(_sessionId: string, paths: string[]): Promise<SessionData> {
  let mainPaths = paths.filter((p) => parentSessionDirOf(p) === null);
  if (mainPaths.length === 0) mainPaths = paths;
  const mainSet = new Set(mainPaths);
  const mainEvents = mainPaths.flatMap((p) => parseGrokSession(p)?.events ?? []);

  const subagents: SubagentSource[] = [];
  const attached = new Set<string>();
  for (const p of mainPaths) {
    const cwdDir = dirname(dirname(p));
    for (const meta of subagentMetas(dirname(p))) {
      const childPath = join(cwdDir, meta.childId, 'chat_history.jsonl');
      const child = parseGrokSession(childPath);
      if (!child) continue;
      attached.add(childPath);
      subagents.push({
        agentId: child.ownId,
        agentType: meta.agentType,
        description: meta.description,
        events: child.events,
      });
    }
  }

  for (const p of paths) {
    if (mainSet.has(p) || attached.has(p)) continue;
    const child = parseGrokSession(p);
    if (!child) continue;
    subagents.push({ agentId: child.ownId, agentType: '', description: '', events: child.events });
  }
  return { mainEvents, subagents };
}

const sync: SyncFiles = {
  companions(chatPath) {
    const sessionDir = dirname(chatPath);
    const candidates = [join(sessionDir, 'summary.json'), join(sessionDir, 'updates.jsonl')];
    let children: string[] = [];
    try {
      children = readdirSync(join(sessionDir, 'subagents'));
    } catch {}
    for (const id of children) candidates.push(join(sessionDir, 'subagents', id, 'meta.json'));
    return candidates.filter((p) => isFileWithin(sessionDir, p));
  },
  ...NO_SHARED_FILES,
};

export const grokConnector: AgentConnector = {
  id: 'grok',
  label: 'Grok CLI',
  get sourceDir() {
    return grokSessionsDir();
  },
  roots: () => [{ name: 'sessions', path: grokSessionsDir() }],
  discover,
  skills: grokSkills,
  mcpServers: grokMcpServers,
  hooks: grokHookEntries,
  plugins: grokPlugins,
  prepare,
  eventsProjectionSql,
  auxProjections,
  loadSession,
  sync,
  statFile: foldedStat,
  harnessConfig: () => [
    g('instructions', join(grokHome(), 'AGENTS.md')),
    p('instructions', 'AGENTS.md'),
    g('settings', join(grokHome(), 'config.toml'), '[permission]'),
    p('settings', '.grok/config.toml', '[permission]'),
    g('hooks', join(grokHome(), 'hooks')),
    g('skills', join(grokHome(), 'skills')),
    g('mcp', join(grokHome(), 'config.toml'), '[mcp_servers]'),
  ],
  resumeSpec: (id) => ({
    resumeArgv: ['grok', '--resume', id],
    forkArgv: ['grok', '--resume', id, '--fork-session'],
  }),
};
