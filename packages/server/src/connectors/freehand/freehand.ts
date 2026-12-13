/**
 * FreeHand connector (https://github.com/microsoft/FreeHand).
 *
 * Source layout: `~/.freehand/sessions/<YYYYMMDD-HHMMSS-hex6>/` — a directory
 * per session; `log/journal.jsonl` is the transcript, with `session.json`,
 * `task.md`, `log/outputs/` and `images/` around it (see `normalize.ts`). The
 * facts are spread across those files, so `prepare()` normalizes a session to
 * canonical NDJSON and `eventsProjectionSql` reads that 1:1.
 *
 * FreeHand has no subagent tool: a session that delegates runs `freehand -p`
 * through bash, and the child records no parent, so children list as their own
 * sessions (as Junie's do). Global memory is `~/.freehand/AGENTS.md`; MCP
 * servers and hooks come from `config.json` (`extensions.ts`). FreeHand has no
 * plugins or subagent definitions, so neither hook is implemented.
 *
 * STRICTLY READ-ONLY with respect to ~/.freehand — files are only ever read.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { MemorySource } from '@claudescope/shared';
import { freehandHome, freehandSessionsDir } from '../../settings.js';
import type { SessionData } from '../../data/session-loader.js';
import { contractHome } from '../../util/paths.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, SkillEntry, SourceRoot, SyncFiles } from '../types.js';
import { NO_SHARED_FILES, isFileWithin } from '../sync-files.js';
import { canonicalProjectionSql, compactionsProjectionSql, titlesProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { mcpToolPrefix } from '../tool-names.js';
import { readSkillDirs } from '../skill-md.js';
import { filesIn } from '../extensions/config-files.js';
import { freehandHookEntries, freehandMcpServers } from './extensions.js';
import { forkParentsPresent, journalPath, parseFreehandSession, sessionDirOf, toCanonicalRows } from './normalize.js';
import { globalTarget as g, projectTarget as p } from '../harness-config.js';

const cache = ndjsonCache('freehand');

/**
 * Fold a session's files into one change signal. The discovery unit is the
 * journal, but the title lands in `session.json` after the first reply, and a
 * headless task in `task.md` — so both count toward mtime/size. A synced
 * output can land after its journal, and its error text is indexed, so the
 * outputs dir's mtime counts too, and so does a synced fork's parent
 * appearing ({@link forkParentsPresent}).
 */
function foldedStat(path: string): Pick<DiscoveredFile, 'mtimeMs' | 'size'> | null {
  let mtimeMs = 0;
  let size = 0;
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    mtimeMs = Math.floor(st.mtimeMs);
    size = st.size;
  } catch {
    return null; // no journal yet — not a session (or it vanished)
  }
  const sessionDir = sessionDirOf(path);
  for (const sibling of ['session.json', 'task.md']) {
    try {
      const st = statSync(join(sessionDir, sibling));
      mtimeMs = Math.max(mtimeMs, Math.floor(st.mtimeMs));
      size += st.size;
    } catch {
      /* optional companion */
    }
  }
  try {
    mtimeMs = Math.max(mtimeMs, Math.floor(statSync(join(sessionDir, 'log', 'outputs')).mtimeMs));
  } catch {
    /* no outputs yet */
  }
  return { mtimeMs, size: size + forkParentsPresent(path) };
}

/** Every `<id>/log/journal.jsonl` directly under the sessions dir. */
function discover(root: SourceRoot): DiscoveredFile[] {
  const out: DiscoveredFile[] = [];
  let dirs: import('node:fs').Dirent[];
  try {
    dirs = readdirSync(root.path, { withFileTypes: true });
  } catch {
    return out; // no FreeHand install
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const path = journalPath(join(root.path, dir.name));
    const st = foldedStat(path);
    if (st) out.push({ path, ...st });
  }
  return out;
}

async function prepare(filePath: string): Promise<void> {
  const session = parseFreehandSession(filePath, { forks: true });
  cache.write(filePath, session ? toCanonicalRows(session, filePath) : []);
}

function eventsProjectionSql(filePath: string): string {
  return canonicalProjectionSql(cache.path(filePath), { provider: false, dedup: true });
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
  opts: { resolveImages?: boolean } = {},
): Promise<SessionData> {
  const resolveImages = opts.resolveImages ?? true;
  const mainEvents = paths.flatMap((p) => parseFreehandSession(p, { resolveImages })?.events ?? []);
  return { mainEvents, subagents: [] };
}

/** FreeHand's own skills dir; the project dirs it also reads are out of scope by design. */
function skills(): SkillEntry[] {
  return readSkillDirs([{ dir: join(freehandHome(), 'skills'), origin: 'user' }]);
}

/**
 * `~/.freehand/AGENTS.md`, the person's instructions for every session. The
 * project's own AGENTS.md lives in the repo and is out of scope.
 */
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
    return []; // absent
  }
}

/**
 * The session dir's read set beside the journal. A fork's copied outputs live
 * in its parent's dir, so they sync with the parent, never as the fork's.
 */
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
  get sourceDir() {
    return freehandSessionsDir();
  },
  roots: () => [{ name: 'sessions', path: freehandSessionsDir() }],
  discover,
  prepare,
  eventsProjectionSql,
  auxProjections,
  loadSession,
  skills,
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
