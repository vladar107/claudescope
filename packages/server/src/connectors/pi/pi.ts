import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { piHome, piSessionsDir } from '../../settings.js';
import type { SessionData, SubagentSource } from '../../data/session-loader.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, SourceRoot, SyncFiles } from '../types.js';
import { NO_SHARED_FILES } from '../sync-files.js';
import { canonicalProjectionSql, compactionsProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { parentSessionFile, parsePiSession, subagentRuns, toCanonicalRows } from './normalize.js';
import { piSkills } from './skills.js';
import { piSubagents } from './subagents.js';
import { piPlugins } from './extensions.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';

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
  const rows = session ? toCanonicalRows(session, filePath) : [];
  cache.write(filePath, rows);
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath), { provider: true });
}

function auxProjections(filePath: string): AuxProjections {
  return { compactions: compactionsProjectionSql(cache.path(filePath)) };
}

async function loadSession(_sessionId: string, paths: string[]): Promise<SessionData> {
  let mainPaths = paths.filter((p) => parentSessionFile(p) === null);
  if (mainPaths.length === 0) mainPaths = paths;
  const mainSet = new Set(mainPaths);
  const mainEvents = mainPaths.flatMap((p) => parsePiSession(p)?.events ?? []);

  const subagents: SubagentSource[] = [];
  const attached = new Set<string>();
  for (const p of mainPaths) {
    const childRoot = join(dirname(p), basename(p, '.jsonl'));
    for (const run of subagentRuns(p)) {
      const childPath = join(childRoot, run.runId, `run-${run.runIndex}`, 'session.jsonl');
      const child = parsePiSession(childPath);
      if (!child) continue;
      attached.add(childPath);
      subagents.push({
        agentId: child.ownId,
        agentType: run.agentType,
        description: run.description,
        events: child.events,
      });
    }
  }

  for (const p of paths) {
    if (mainSet.has(p) || attached.has(p)) continue;
    const child = parsePiSession(p);
    if (!child) continue;
    subagents.push({ agentId: child.ownId, agentType: '', description: '', events: child.events });
  }
  return { mainEvents, subagents };
}

const sync: SyncFiles = { companions: () => [], ...NO_SHARED_FILES };

export const piConnector: AgentConnector = {
  id: 'pi',
  label: 'pi',
  get sourceDir() {
    return piSessionsDir();
  },
  roots: () => [{ name: 'sessions', path: piSessionsDir() }],
  discover,
  prepare,
  eventsProjectionSql,
  auxProjections,
  loadSession,
  sync,
  skills: piSkills,
  subagents: piSubagents,
  plugins: piPlugins,
  harnessConfig: () => [
    g('instructions', join(piHome(), 'AGENTS.md')),
    p('instructions', 'AGENTS.md'),
    g('hooks', join(piHome(), 'extensions'), 'a tool_call handler in an extension'),
    g('skills', join(piHome(), 'skills')),
    g('subagents', join(piHome(), 'agents')),
  ],
  resumeSpec: (id) => ({
    resumeArgv: ['pi', '--session', id],
    forkArgv: ['pi', '--fork', id],
  }),
};
