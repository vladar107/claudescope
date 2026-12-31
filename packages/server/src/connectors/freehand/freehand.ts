import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { MemorySource } from '@claudescope/shared';
import { freehandHome, freehandSessionsDir } from '../../settings.js';
import type { LoadSessionOptions, SessionData } from '../../data/sessions/loader.js';
import { contractHome } from '../../util/paths.js';
import type {
  AgentConnector,
  AuxProjections,
  DiscoveredFile,
  ReportUnreadable,
  SkillEntry,
  SourceRoot,
  SyncFiles,
} from '../types.js';
import { NO_SHARED_FILES, isFileWithin } from '../sync-files.js';
import { canonicalProjectionSql, compactionsProjectionSql, titlesProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { readEach } from '../read-each.js';
import { assertReadable, isAbsent, listDir } from '../source-files.js';
import { mcpToolPrefix } from '../tool-names.js';
import { readSkillDirs } from '../skill-md.js';
import { filesIn } from '../extensions/config-files.js';
import { freehandHookEntries, freehandMcpServers } from './extensions.js';
import { forkParentsPresent, journalPath, parseFreehandSession, sessionDirOf, toCanonicalRows } from './normalize.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';
import { projectSkillsIn } from '../project-extensions.js';

const cache = ndjsonCache('freehand');

function foldedStat(path: string, unreadable?: ReportUnreadable): Pick<DiscoveredFile, 'mtimeMs' | 'size'> | null {
  let mtimeMs = 0;
  let size = 0;
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    mtimeMs = Math.floor(st.mtimeMs);
    size = st.size;
  } catch (err) {
    if (!isAbsent(err)) unreadable?.(path);
    return null;
  }
  const sessionDir = sessionDirOf(path);
  for (const sibling of ['session.json', 'task.md']) {
    try {
      const st = statSync(join(sessionDir, sibling));
      mtimeMs = Math.max(mtimeMs, Math.floor(st.mtimeMs));
      size += st.size;
    } catch {}
  }
  try {
    mtimeMs = Math.max(mtimeMs, Math.floor(statSync(join(sessionDir, 'log', 'outputs')).mtimeMs));
  } catch {}
  return { mtimeMs, size: size + forkParentsPresent(path) };
}

function discover(root: SourceRoot, unreadable?: ReportUnreadable): DiscoveredFile[] {
  const out: DiscoveredFile[] = [];
  for (const dir of listDir(root.path, unreadable)) {
    if (!dir.isDirectory()) continue;
    const path = journalPath(join(root.path, dir.name));
    const st = foldedStat(path, unreadable);
    if (st) out.push({ path, ...st });
  }
  return out;
}

async function prepare(filePath: string): Promise<string[]> {
  const sessionDir = sessionDirOf(filePath);
  assertReadable(join(sessionDir, 'session.json'), join(sessionDir, 'task.md'));
  const session = parseFreehandSession(filePath, { forks: true, fullOutput: true });
  const unread = session?.unreadOutputs ?? [];
  cache.write(filePath, session ? toCanonicalRows(session, filePath) : null, unread.length === 0);
  // Failing the load would also stop a fork, whose copied records use the output of its parent.
  return unread;
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath));
}

function auxProjections(filePath: string): AuxProjections {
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
  const mainEvents = (
    await readEach(paths, opts.signal, (p) => parseFreehandSession(p, { resolveImages })?.events ?? [])
  ).flat();
  return { mainEvents, subagents: [] };
}

function skills(): SkillEntry[] {
  return readSkillDirs([{ dir: join(freehandHome(), 'skills'), origin: 'user' }]);
}

function globalMemory(): MemorySource[] {
  const path = join(freehandHome(), 'AGENTS.md');
  try {
    const markdown = readFileSync(path, 'utf8');
    if (!markdown.trim()) return [];
    return [
      {
        provenance: 'user-authored',
        kind: 'document',
        title: 'AGENTS.md (global)',
        markdown,
        sourcePath: contractHome(path),
        updatedAt: new Date(statSync(path).mtimeMs).toISOString(),
      },
    ];
  } catch {
    return [];
  }
}

const sync: SyncFiles = {
  companions(path) {
    const sessionDir = sessionDirOf(path);
    const candidates = [
      join(sessionDir, 'session.json'),
      join(sessionDir, 'task.md'),
      ...filesIn(join(sessionDir, 'log', 'outputs'), ''),
      ...filesIn(join(sessionDir, 'images'), ''),
    ];
    return candidates.filter((p) => isFileWithin(sessionDir, p));
  },
  ...NO_SHARED_FILES,
};

export const freehandConnector: AgentConnector = {
  id: 'freehand',
  label: 'FreeHand',
  indexRevision: 1,
  get sourceDir() {
    return freehandSessionsDir();
  },
  roots: () => [{ name: 'sessions', path: freehandSessionsDir() }],
  discover,
  prepare,
  eventsProjectionSql,
  auxProjections,
  secretScan: cache.secretScan,
  loadSession,
  skills,
  projectSkills: (dir) => projectSkillsIn(dir, ['.agents/skills', '.freehand/skills']),
  globalMemory,
  mcpServers: freehandMcpServers,
  mcpToolPrefix,
  hooks: freehandHookEntries,
  statFile: foldedStat,
  sync,
  harnessConfig: () => [
    g('instructions', join(freehandHome(), 'AGENTS.md')),
    p('instructions', 'AGENTS.md'),
    g('hooks', join(freehandHome(), 'config.json'), 'hooks (pre_bash blocks a command)'),
    g('skills', join(freehandHome(), 'skills')),
    g('mcp', join(freehandHome(), 'config.json'), 'mcp_servers'),
  ],
  resumeSpec: (id) => ({
    resumeArgv: ['freehand', '--resume', id],
    forkArgv: ['freehand', '--resume', id, '--fork'],
  }),
};
