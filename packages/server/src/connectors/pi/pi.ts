import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { piHome, piSessionsDir } from '../../settings.js';
import type { LoadSessionOptions, SessionData, SubagentSource } from '../../data/sessions/loader.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, SourceRoot, SyncFiles } from '../types.js';
import { NO_SHARED_FILES } from '../sync-files.js';
import { canonicalProjectionSql, compactionsProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { readEach } from '../read-each.js';
import {
  parentSessionFile,
  parsePiSession,
  sessionIdOf,
  subagentRuns,
  toCanonicalRows,
  type PiSubagentRun,
} from './normalize.js';
import { piSkills } from './skills.js';
import { piProjectSubagents, piSubagents } from './subagents.js';
import {
  piMcpConfigPath,
  piMcpServers,
  piPlugins,
  piProjectMcpServers,
  piProjectPlugins,
} from './extensions.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';
import { projectSkillsIn } from '../project-extensions.js';

const cache = ndjsonCache('pi');

function discover(root: SourceRoot): DiscoveredFile[] {
  const out: DiscoveredFile[] = [];
  const walk = (dir: string): void => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const st = statSync(full);
          out.push({ path: full, mtimeMs: Math.floor(st.mtimeMs), size: st.size });
        } catch {}
      }
    }
  };
  walk(root.path);
  return out;
}

async function prepare(filePath: string): Promise<void> {
  const session = parsePiSession(filePath);
  const rows = session ? toCanonicalRows(session, filePath) : null;
  cache.write(filePath, rows);
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath));
}

function auxProjections(filePath: string): AuxProjections {
  return { compactions: compactionsProjectionSql(cache.path(filePath)) };
}

async function loadSession(
  _sessionId: string,
  paths: string[],
  opts: LoadSessionOptions = {},
): Promise<SessionData> {
  const pathSet = new Set(paths);
  const hasIndexedAncestor = (path: string): boolean => {
    for (let p = parentSessionFile(path); p; p = parentSessionFile(p)) if (pathSet.has(p)) return true;
    return false;
  };
  let mainPaths = paths.filter((p) => parentSessionFile(p) === null);
  if (mainPaths.length === 0) mainPaths = paths.filter((p) => !hasIndexedAncestor(p));
  const mainSet = new Set(mainPaths);
  const mainEvents = (await readEach(mainPaths, opts.signal, (p) => parsePiSession(p)?.events ?? [])).flat();

  const runByPath = new Map<string, PiSubagentRun>();
  const visited = new Set<string>();
  const collectRuns = (p: string): void => {
    if (visited.has(p)) return;
    visited.add(p);
    const childRoot = join(dirname(p), basename(p, '.jsonl'));
    for (const run of subagentRuns(p)) {
      const childPath = join(childRoot, run.runId, `run-${run.runIndex}`, 'session.jsonl');
      if (mainSet.has(childPath) || runByPath.has(childPath)) continue;
      runByPath.set(childPath, run);
      collectRuns(childPath);
    }
  };
  for (const p of [...mainPaths, ...paths]) collectRuns(p);

  const subagents: SubagentSource[] = [];
  const childPaths = [...new Set([...runByPath.keys(), ...paths])].filter((p) => !mainSet.has(p));
  for (const { p, child } of await readEach(childPaths, opts.signal, (p) => ({ p, child: parsePiSession(p) }))) {
    if (!child) continue;
    const run = runByPath.get(p);
    const parentFile = parentSessionFile(p);
    subagents.push({
      agentId: child.ownId,
      agentType: run?.agentType ?? '',
      description: run?.description ?? '',
      ...(parentFile && !mainSet.has(parentFile) ? { parentAgentId: sessionIdOf(parentFile) ?? parentFile } : {}),
      events: child.events,
    });
  }
  return { mainEvents, subagents };
}

const sync: SyncFiles = { companions: () => [], ...NO_SHARED_FILES };

export const piConnector: AgentConnector = {
  id: 'pi',
  label: 'pi',
  indexRevision: 1,
  get sourceDir() {
    return piSessionsDir();
  },
  roots: () => [{ name: 'sessions', path: piSessionsDir() }],
  discover,
  prepare,
  eventsProjectionSql,
  auxProjections,
  secretScan: cache.secretScan,
  loadSession,
  sync,
  skills: piSkills,
  projectSkills: (dir) => [
    ...projectSkillsIn(dir, ['.pi/skills'], { recursive: true }),
    ...projectSkillsIn(dir, ['.agents/skills']),
  ],
  subagents: piSubagents,
  projectSubagents: piProjectSubagents,
  mcpServers: piMcpServers,
  projectMcpServers: piProjectMcpServers,
  plugins: piPlugins,
  projectPlugins: piProjectPlugins,
  harnessConfig: () => [
    g('instructions', join(piHome(), 'AGENTS.md')),
    p('instructions', 'AGENTS.md'),
    g('hooks', join(piHome(), 'extensions'), 'a tool_call handler in an extension'),
    g('skills', join(piHome(), 'skills')),
    g('subagents', join(piHome(), 'agents')),
    g('mcp', piMcpConfigPath(), 'mcpServers'),
  ],
  resumeSpec: (id) => ({
    resumeArgv: ['pi', '--session', id],
    forkArgv: ['pi', '--fork', id],
  }),
};
