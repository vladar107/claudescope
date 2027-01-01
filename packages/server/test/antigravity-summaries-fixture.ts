import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { sha256 } from './helpers.js';

export interface SummaryRow {
  id: string;
  title?: string;
  /** Folders become `file://` URIs; a string is stored as it is. */
  workspace?: string[] | string;
  project?: string;
  /** The text of the conversation, which the app keeps for its search. */
  content?: string;
}

export const PROJECT_UUID = '5d0c7a52-3f0e-4b7e-9a51-0c9f6f3f1b11';
export const summariesDb = (root: string): string => join(root, 'conversation_summaries.db');
/** What the connector makes of a folder that it reads from a URI, as Windows adds a drive. */
export const localPath = (folder: string): string => resolve(folder);
export const folderUri = (folder: string): string => pathToFileURL(localPath(folder)).href;

const quoted = (s: string): string => `'${s.replaceAll("'", "''")}'`;

export const SUMMARIES_SCHEMA =
  'CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text PRIMARY KEY, title text, preview text, step_count integer, workspace_uris text, project_id text, content text)';

export function summarySql({ id, title = '', workspace = '', project = PROJECT_UUID, content = '' }: SummaryRow): string {
  const uris = typeof workspace === 'string' ? workspace : JSON.stringify(workspace.map(folderUri));
  const values = [id, title, uris, project, content].map(quoted).join(', ');
  return `INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, workspace_uris, project_id, content) VALUES (${values})`;
}

/** Adds or replaces rows and closes the database, as an app that is quit leaves it: in WAL mode, with no file beside it. */
export function writeSummaries(root: string, rows: SummaryRow[]): string {
  mkdirSync(root, { recursive: true });
  const path = summariesDb(root);
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA journal_mode=WAL; ${SUMMARIES_SCHEMA}`);
    for (const row of rows) db.exec(summarySql(row));
  } finally {
    db.close();
  }
  return path;
}

export function deleteSummary(root: string, id: string): void {
  const db = new DatabaseSync(summariesDb(root));
  try {
    db.exec(`DELETE FROM conversation_summaries WHERE conversation_id = ${quoted(id)}`);
  } finally {
    db.close();
  }
}

export interface Writer {
  exec(sql: string): Promise<void>;
  /** The app is quit. */
  close(): Promise<void>;
  /** The app crashes. */
  kill(): Promise<void>;
}

const WRITER = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
console.log('ready');
require('node:readline').createInterface({ input: process.stdin })
  .on('line', (line) => { db.exec(JSON.parse(line)); console.log('done'); })
  .on('close', () => db.close());
`;

/** Another process that has the database open and never moves its log into it, as the app does for a while. */
export async function startWriter(path: string): Promise<Writer> {
  mkdirSync(dirname(path), { recursive: true });
  const child = spawn(process.execPath, ['--no-warnings', '-e', WRITER, path], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const answer = async (): Promise<void> => {
    if ((await answers.next()).done) throw new Error('the writer stopped');
  };
  await answer();
  return {
    async exec(sql) {
      child.stdin.write(`${JSON.stringify(sql)}\n`);
      await answer();
    },
    async close() {
      child.stdin.end();
      await exited;
    },
    async kill() {
      child.kill('SIGKILL');
      await exited;
    },
  };
}

/** Every file below the folder, so that a file that was created, changed, replaced or deleted makes a difference. */
export function filesIn(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  return Object.fromEntries(
    files
      .map((e) => join(e.parentPath, e.name))
      .sort()
      .map((path) => {
        const { ino, size, mtimeNs } = statSync(path, { bigint: true });
        return [path, `${ino}:${size}:${mtimeNs}:${sha256(readFileSync(path))}`];
      }),
  );
}
