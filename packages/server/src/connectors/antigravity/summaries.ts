import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NO_PROJECT_CWD } from '../canonical.js';
import { readForeignDatabase } from '../foreign-sqlite.js';
import { rec, str } from '../json.js';
import { isAbsent, isAccessible } from '../source-files.js';

/** What the app's list of conversations says about one. Empty strings stand for what it does not say. */
export interface ConversationSummary {
  title: string;
  cwd: string;
}

export interface Summaries {
  byConv: ReadonlyMap<string, ConversationSummary>;
  /** False when the list is there but could not be read, so that it may miss a conversation. */
  read: boolean;
}

const OUTSIDE_OF_PROJECT = 'outside-of-project';

export const summariesDbPath = (appDataDir: string): string => join(appDataDir, 'conversation_summaries.db');

/** Stands for the database on other machines, because that one holds the text of every conversation. */
export const syncedSummariesPath = (appDataDir: string): string => join(appDataDir, 'conversation_summaries.jsonl');

/** The first local folder: a session has one project, and the app lists the folders in the order of its workspace. */
function firstFolder(workspaceUris: string): string {
  let uris: unknown;
  try {
    uris = JSON.parse(workspaceUris);
  } catch {
    return '';
  }
  for (const uri of Array.isArray(uris) ? uris : []) {
    try {
      return resolve(fileURLToPath(str(uri)));
    } catch {}
  }
  return '';
}

function fromDatabase(appDataDir: string): Map<string, ConversationSummary> {
  const rows = readForeignDatabase(summariesDbPath(appDataDir), (db) =>
    db
      .prepare('SELECT conversation_id, title, workspace_uris, project_id FROM conversation_summaries ORDER BY conversation_id')
      .all(),
  );
  const out = new Map<string, ConversationSummary>();
  for (const r of rows) {
    const folder = firstFolder(str(r.workspace_uris));
    const cwd = folder || (str(r.project_id) === OUTSIDE_OF_PROJECT ? NO_PROJECT_CWD : '');
    const title = str(r.title).trim();
    if (str(r.conversation_id) && (title || cwd)) out.set(str(r.conversation_id), { title, cwd });
  }
  return out;
}

function fromSyncedFile(appDataDir: string): Map<string, ConversationSummary> {
  const out = new Map<string, ConversationSummary>();
  for (const line of readFileSync(syncedSummariesPath(appDataDir), 'utf8').split('\n')) {
    try {
      const r = rec(JSON.parse(line));
      if (str(r.conversationId)) out.set(str(r.conversationId), { title: str(r.title), cwd: str(r.workspace) });
    } catch {}
  }
  return out;
}

function statOf(path: string): { version: string; size: number } {
  try {
    const { ino, size, mtimeMs } = statSync(path);
    return { version: `${ino}:${size}:${mtimeMs}:${isAccessible(path)}`, size };
  } catch (err) {
    return { version: isAbsent(err) ? '' : 'unreadable', size: 0 };
  }
}

const LARGE_BYTES = 16 << 20;
const PAUSE_MS = 30_000;

const known = new Map<string, { version: string; readAt: number; summaries: Summaries }>();

export function readSummaries(appDataDir: string): Summaries {
  const db = summariesDbPath(appDataDir);
  const files = [db, `${db}-wal`, syncedSummariesPath(appDataDir)].map(statOf);
  const version = files.map((f) => f.version).join('|');
  const last = known.get(appDataDir);
  if (last) {
    const recent = Date.now() - last.readAt < PAUSE_MS;
    const large = files.reduce((sum, f) => sum + f.size, 0) > LARGE_BYTES;
    // A running app changes the database at every step, and each read copies all of it.
    if (last.version === version ? last.summaries.read || recent : large && recent) return last.summaries;
  }
  let summaries: Summaries;
  try {
    const byConv = files[0]!.version
      ? fromDatabase(appDataDir)
      : files[2]!.version
        ? fromSyncedFile(appDataDir)
        : new Map<string, ConversationSummary>();
    summaries = { byConv, read: true };
  } catch {
    summaries = { byConv: last?.summaries.byConv ?? new Map(), read: false };
  }
  known.set(appDataDir, { version, readAt: Date.now(), summaries });
  return summaries;
}

/** The lines of every conversation in the database. Throws when it cannot be read, so that the last upload stays. */
export function syncedSummariesText(appDataDir: string): string {
  const { byConv, read } = readSummaries(appDataDir);
  if (!read) throw new Error('the conversation database could not be read');
  return [...byConv]
    .map(([conversationId, { title, cwd }]) => `${JSON.stringify({ conversationId, title, workspace: cwd })}\n`)
    .join('');
}
