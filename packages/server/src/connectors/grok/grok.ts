import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { grokHome, grokSessionsDir } from '../../settings.js';
import type { LoadSessionOptions, SessionData, SubagentSource } from '../../data/sessions/loader.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, SourceRoot, SyncFiles } from '../types.js';
import { NO_SHARED_FILES, isFileWithin } from '../sync-files.js';
import { canonicalProjectionSql, titlesProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { readEach } from '../read-each.js';
import { mcpToolPrefix } from '../tool-names.js';
import {
  parentSessionDirOf,
  parseGrokSession,
  rootSessionDirOf,
  subagentMetas,
  toCanonicalRows,
  type GrokSubagentMeta,
} from './normalize.js';
import { grokProjectSkills, grokSkills } from './skills.js';
import {
  grokHookEntries,
  grokMcpServers,
  grokPlugins,
  grokProjectHooks,
  grokProjectMcpServers,
  grokProjectPlugins,
} from './extensions.js';
import { grokProjectSubagents, grokSubagents } from './subagents.js';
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

function parentChatPath(chatPath: string): string | null {
  const parentDir = parentSessionDirOf(chatPath);
  return parentDir ? join(parentDir, 'chat_history.jsonl') : null;
}

function isInLinkCycle(chatPath: string): boolean {
  return parentSessionDirOf(chatPath) !== null && rootSessionDirOf(chatPath) === dirname(chatPath);
}

async function loadSession(
  _sessionId: string,
  paths: string[],
  opts: LoadSessionOptions = {},
): Promise<SessionData> {
  const pathSet = new Set(paths);
  const hasIndexedAncestor = (path: string): boolean => {
    const seen = new Set([path]);
    for (let p = parentChatPath(path); p && !seen.has(p); p = parentChatPath(p)) {
      if (pathSet.has(p)) return true;
      seen.add(p);
    }
    return false;
  };
  let mainPaths = paths.filter((p) => rootSessionDirOf(p) === dirname(p));
  if (mainPaths.length === 0) mainPaths = paths.filter((p) => !hasIndexedAncestor(p));
  const mainSet = new Set(mainPaths);
  const mainEvents = (await readEach(mainPaths, opts.signal, (p) => parseGrokSession(p)?.events ?? [])).flat();

  const metaByPath = new Map<string, { meta: GrokSubagentMeta; parentPath: string }>();
  const visited = new Set<string>();
  const collectMetas = (p: string): void => {
    if (visited.has(p)) return;
    visited.add(p);
    const cwdDir = dirname(dirname(p));
    for (const meta of subagentMetas(dirname(p))) {
      const childPath = join(cwdDir, meta.childId, 'chat_history.jsonl');
      if (mainSet.has(childPath) || metaByPath.has(childPath) || isInLinkCycle(childPath)) continue;
      metaByPath.set(childPath, { meta, parentPath: p });
      collectMetas(childPath);
    }
  };
  for (const p of [...mainPaths, ...paths]) collectMetas(p);

  const subagents: SubagentSource[] = [];
  const childPaths = [...new Set([...metaByPath.keys(), ...paths])].filter((p) => !mainSet.has(p));
  for (const { p, child } of await readEach(childPaths, opts.signal, (p) => ({ p, child: parseGrokSession(p) }))) {
    if (!child) continue;
    const link = metaByPath.get(p);
    const parentPath = link?.parentPath ?? parentChatPath(p);
    subagents.push({
      agentId: child.ownId,
      agentType: link?.meta.agentType ?? '',
      description: link?.meta.description ?? '',
      ...(parentPath && !mainSet.has(parentPath) ? { parentAgentId: basename(dirname(parentPath)) } : {}),
      events: child.events,
    });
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
  indexRevision: 1,
  get sourceDir() {
    return grokSessionsDir();
  },
  roots: () => [{ name: 'sessions', path: grokSessionsDir() }],
  discover,
  skills: grokSkills,
  projectSkills: grokProjectSkills,
  subagents: grokSubagents,
  projectSubagents: grokProjectSubagents,
  mcpServers: grokMcpServers,
  projectMcpServers: grokProjectMcpServers,
  mcpToolPrefix,
  hooks: grokHookEntries,
  projectHooks: grokProjectHooks,
  plugins: grokPlugins,
  projectPlugins: grokProjectPlugins,
  prepare,
  eventsProjectionSql,
  auxProjections,
  secretScan: cache.secretScan,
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
    g('subagents', join(grokHome(), 'agents')),
    g('mcp', join(grokHome(), 'config.toml'), '[mcp_servers]'),
  ],
  resumeSpec: (id) => ({
    resumeArgv: ['grok', '--resume', id],
    forkArgv: ['grok', '--resume', id, '--fork-session'],
  }),
};
