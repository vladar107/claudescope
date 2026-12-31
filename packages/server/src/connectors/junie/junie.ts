import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { MemorySource } from '@claudescope/shared';
import { junieHome, junieSessionsDir } from '../../settings.js';
import { contractHome } from '../../util/paths.js';
import type { LoadSessionOptions, SessionData } from '../../data/sessions/loader.js';
import type {
  AgentConnector,
  AuxProjections,
  DiscoveredFile,
  ReportUnreadable,
  SourceRoot,
  SyncFiles,
} from '../types.js';
import { filterJsonlEntries, segmentsUnder, sharedFileAt } from '../sync-files.js';
import { canonicalProjectionSql, titlesProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { readEach } from '../read-each.js';
import { isAbsent, statSource } from '../source-files.js';
import { parseSession, toCanonicalRows } from './normalize.js';
import { junieHooks, junieMcpServers, juniePlugins, junieProjectPlugins } from './extensions.js';
import { junieSkills } from './skills.js';
import { junieProjectSubagents, junieSubagents } from './subagents.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';
import { projectMcpJson, projectSkillsIn } from '../project-extensions.js';

const cache = ndjsonCache('junie');

function discover(root: SourceRoot, unreadable?: ReportUnreadable): DiscoveredFile[] {
  const sessionsDir = root.path;
  const indexPath = join(sessionsDir, 'index.jsonl');
  let raw: string;
  try {
    raw = readFileSync(indexPath, 'utf8');
  } catch (err) {
    // Without the index no session is known to be gone.
    if (!isAbsent(err)) unreadable?.(sessionsDir);
    return [];
  }
  const out: DiscoveredFile[] = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let sessionId: string;
    try {
      sessionId = String((JSON.parse(t) as { sessionId?: unknown }).sessionId ?? '');
    } catch {
      continue;
    }
    if (!sessionId || /[/\\]/.test(sessionId) || sessionId === '.' || sessionId === '..') continue;
    const full = join(sessionsDir, sessionId, 'events.jsonl');
    const st = statSource(full, unreadable);
    if (st) out.push({ path: full, ...st });
  }
  return out;
}

async function prepare(filePath: string): Promise<void> {
  const session = parseSession(filePath);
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
  _sessionId: string,
  paths: string[],
  opts: LoadSessionOptions = {},
): Promise<SessionData> {
  const mainEvents = (await readEach(paths, opts.signal, (p) => parseSession(p)?.events ?? [])).flat();
  return { mainEvents, subagents: [] };
}

function globalMemory(): MemorySource[] {
  const agentsPath = join(junieHome(), 'AGENTS.md');
  try {
    const markdown = readFileSync(agentsPath, 'utf8');
    if (!markdown.trim()) return [];
    return [
      {
        provenance: 'user-authored',
        kind: 'document',
        title: 'AGENTS.md (global)',
        markdown,
        sourcePath: contractHome(agentsPath),
        updatedAt: new Date(statSync(agentsPath).mtimeMs).toISOString(),
      },
    ];
  } catch {
    return [];
  }
}

const sync: SyncFiles = {
  companions: () => [],
  sharedPaths: (root) => [join(root.path, 'index.jsonl')],
  sharedFiles: (root) => sharedFileAt(root, 'index.jsonl'),
  filterShared(sharedPath, content, selected, root) {
    if (sharedPath !== join(root.path, 'index.jsonl')) return '';
    const ids = new Set<string>();
    for (const p of selected) {
      const segs = segmentsUnder(root.path, p);
      if (segs?.length === 2 && segs[1] === 'events.jsonl') ids.add(segs[0]!);
    }
    return filterJsonlEntries(content, (e) => typeof e.sessionId === 'string' && ids.has(e.sessionId));
  },
};

export const junieConnector: AgentConnector = {
  id: 'junie',
  label: 'Junie',
  indexRevision: 1,
  get sourceDir() {
    return junieSessionsDir();
  },
  roots: () => [{ name: 'sessions', path: junieSessionsDir() }],
  discover,
  prepare,
  eventsProjectionSql,
  auxProjections,
  secretScan: cache.secretScan,
  loadSession,
  sync,
  globalMemory,
  skills: junieSkills,
  projectSkills: (dir) => projectSkillsIn(dir, ['.junie/skills', '.agents/skills']),
  subagents: junieSubagents,
  projectSubagents: junieProjectSubagents,
  mcpServers: junieMcpServers,
  projectMcpServers: (dir) => projectMcpJson(dir, ['.junie/mcp/mcp.json']),
  hooks: junieHooks,
  plugins: juniePlugins,
  projectPlugins: junieProjectPlugins,
  harnessConfig: () => [
    g('instructions', join(junieHome(), 'AGENTS.md')),
    p('instructions', '.junie/AGENTS.md'),
    g('settings', join(junieHome(), 'allowlist.json'), 'rules'),
    g('hooks', join(junieHome(), 'config.json'), 'hooks'),
    g('skills', join(junieHome(), 'skills')),
    g('subagents', join(junieHome(), 'agents')),
    g('mcp', join(junieHome(), 'mcp', 'mcp.json')),
  ],
  resumeSpec: (id) => ({ resumeArgv: ['junie', '--session-id', id] }),
};
