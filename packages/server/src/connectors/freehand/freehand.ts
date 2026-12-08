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
 * sessions (as Junie's do). No memory, MCP, hooks or plugins inventory (v1).
 *
 * STRICTLY READ-ONLY with respect to ~/.freehand — files are only ever read.
 */

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { freehandHome, freehandSessionsDir } from '../../settings.js';
import type { SessionData } from '../../data/session-loader.js';
import type { AgentConnector, AuxProjections, DiscoveredFile, SkillEntry, SourceRoot } from '../types.js';
import { canonicalProjectionSql, compactionsProjectionSql, titlesProjectionSql } from '../canonical.js';
import { ndjsonCache } from '../ndjson-cache.js';
import { readSkillDirs } from '../skill-md.js';
import { journalPath, parseFreehandSession, sessionDirOf, toCanonicalRows } from './normalize.js';

const cache = ndjsonCache('freehand');

/**
 * Fold a session's files into one change signal. The discovery unit is the
 * journal, but the title lands in `session.json` after the first reply, and a
 * headless task in `task.md` — so both count toward mtime/size.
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
  return { mtimeMs, size };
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
  statFile: foldedStat,
  resumeSpec: (id) => ({
    resumeArgv: ['freehand', '--resume', id],
    forkArgv: ['freehand', '--resume', id, '--fork'],
  }),
};
