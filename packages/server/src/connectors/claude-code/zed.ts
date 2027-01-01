import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expandHome } from '../../config.js';
import { readForeignDatabase } from '../foreign-sqlite.js';
import { str } from '../json.js';
import { isAbsent } from '../source-files.js';
import type { SessionClients } from '../types.js';

const CLAUDE_AGENT_ID = 'claude-acp';
// Zed writes to its database all the time while it runs, and each read copies all of it.
const PAUSE_MS = 30_000;

function zedDataDir(): string {
  if (process.env.ZED_DATA_DIR) return expandHome(process.env.ZED_DATA_DIR);
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'Zed');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Zed');
  return expandHome(join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'zed'));
}

function versionOf(path: string): string {
  try {
    const { ino, size, mtimeMs } = statSync(path);
    return `${ino}:${size}:${mtimeMs}`;
  } catch (err) {
    if (isAbsent(err)) return '';
    throw err;
  }
}

/** One database for each release channel, as in `db/0-stable/db.sqlite`. */
function databases(dataDir: string): { path: string; version: string }[] {
  const dir = join(dataDir, 'db');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (isAbsent(err)) return [];
    throw err;
  }
  return names
    .filter((name) => name.startsWith('0-') && name !== '0-global')
    .map((name) => join(dir, name, 'db.sqlite'))
    .filter((path) => versionOf(path) !== '')
    .map((path) => ({ path, version: `${versionOf(path)}|${versionOf(`${path}-wal`)}` }));
}

const claudeSessionsIn = (path: string): string[] =>
  readForeignDatabase(path, (db) => {
    // A channel that was last used before Zed had this table.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sidebar_threads'").get()) return [];
    return db
      .prepare('SELECT session_id FROM sidebar_threads WHERE agent_id = ? AND session_id IS NOT NULL')
      .all(CLAUDE_AGENT_ID)
      .map((r) => str(r.session_id));
  });

let last: { version: string; readAt: number; sessionIds: string[] | null } | null = null;

function zedSessionIds(): string[] | null {
  try {
    const found = databases(zedDataDir());
    if (found.length === 0) return [];
    const version = JSON.stringify(found);
    if (last && ((last.sessionIds && last.version === version) || Date.now() - last.readAt < PAUSE_MS)) {
      return last.sessionIds;
    }
    last = { version, readAt: Date.now(), sessionIds: null };
    last.sessionIds = [...new Set(found.flatMap(({ path }) => claudeSessionsIn(path)))].sort();
    return last.sessionIds;
  } catch {
    return null;
  }
}

/** Zed's Claude agent runs on the SDK, and its transcripts do not name Zed. Only Zed's list of threads does. */
export function claudeCodeSessionClients(): SessionClients | null {
  const sessionIds = zedSessionIds();
  // Zed can also list a session that was started in the CLI, which records so itself.
  return sessionIds && { client: 'zed', insteadOf: 'sdk-%', sessionIds };
}
