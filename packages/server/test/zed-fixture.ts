import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface ZedThread {
  /** Null while the agent has not given the thread a session yet. */
  session: string | null;
  agent?: string;
  title?: string;
}

export const zedDb = (dataDir: string, channel = 'stable'): string => join(dataDir, 'db', `0-${channel}`, 'db.sqlite');

const quoted = (s: string | null): string => (s === null ? 'NULL' : `'${s.replaceAll("'", "''")}'`);

export const ZED_SCHEMA =
  'CREATE TABLE IF NOT EXISTS sidebar_threads (thread_id INTEGER PRIMARY KEY, session_id TEXT, agent_id TEXT, title TEXT NOT NULL, folder_paths TEXT)';

export const threadSql = ({ session, agent = 'claude-acp', title = 'A thread' }: ZedThread): string =>
  `INSERT INTO sidebar_threads (session_id, agent_id, title, folder_paths) VALUES (${[session, agent, title, `/folder of ${title}`].map(quoted).join(', ')})`;

/** Runs the statements and closes the database, as Zed leaves it when it quits: in WAL mode, with no file beside it. */
export function execZed(path: string, ...statements: string[]): string {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    for (const sql of statements) db.exec(sql);
  } finally {
    db.close();
  }
  return path;
}

export const addThreads = (path: string, ...threads: ZedThread[]): string => execZed(path, ZED_SCHEMA, ...threads.map(threadSql));

export const deleteThread = (path: string, session: string): string =>
  execZed(path, `DELETE FROM sidebar_threads WHERE session_id = ${quoted(session)}`);
