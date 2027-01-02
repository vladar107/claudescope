import type { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { readSharedCopy, sharedCopyVersion } from '../foreign-sqlite.js';
import { statSource } from '../source-files.js';

export interface OpencodeSessionMeta {
  id: string;
  mtimeMs: number;
  size: number;
}

export interface OpencodeRawSession {
  id: string;
  directory: string;
  title: string;
  parentId: string | null;
  rootId: string;
  messages: { id: string; data: string }[];
  partsByMessage: Map<string, string[]>;
}

// Asked in every pass, and listing reads rows of every session.
let listed: { dbPath: string; version: string; sessions: OpencodeSessionMeta[] } | null = null;

export function listSessions(dbPath: string): OpencodeSessionMeta[] {
  const found = statSource(dbPath, () => {
    throw new Error(`cannot read ${dbPath}`);
  });
  if (!found) return [];
  if (listed?.dbPath === dbPath && listed.version === sharedCopyVersion(dbPath)) return listed.sessions;
  listed = readSharedCopy(dbPath, (db, version) => {
    const rows = db
      .prepare(
        `SELECT s.id AS id,
           max(
             s.time_updated,
             COALESCE((SELECT max(time_updated) FROM message m WHERE m.session_id = s.id), 0),
             COALESCE((SELECT max(time_updated) FROM part    p WHERE p.session_id = s.id), 0)
           ) AS mtime,
           (
             (SELECT count(*) FROM message m WHERE m.session_id = s.id) +
             (SELECT count(*) FROM part    p WHERE p.session_id = s.id)
           ) AS size
         FROM session s`,
      )
      .all() as { id: string; mtime: number; size: number }[];
    const sessions = rows.map((r) => ({
      id: String(r.id),
      mtimeMs: Math.floor(Number(r.mtime)),
      size: Number(r.size),
    }));
    return { dbPath, version, sessions };
  });
  return listed.sessions;
}

export function statSession(dbPath: string, sessionId: string): { mtimeMs: number; size: number } | null {
  if (!existsSync(dbPath)) return null;
  return readSharedCopy(dbPath, (db) => {
    const row = db
      .prepare(
        `SELECT max(
             s.time_updated,
             COALESCE((SELECT max(time_updated) FROM message m WHERE m.session_id = s.id), 0),
             COALESCE((SELECT max(time_updated) FROM part    p WHERE p.session_id = s.id), 0)
           ) AS mtime,
           (
             (SELECT count(*) FROM message m WHERE m.session_id = s.id) +
             (SELECT count(*) FROM part    p WHERE p.session_id = s.id)
           ) AS size
         FROM session s WHERE s.id = ?`,
      )
      .get(sessionId) as { mtime: number; size: number } | undefined;
    if (!row) return null;
    return { mtimeMs: Math.floor(Number(row.mtime)), size: Number(row.size) };
  });
}

function resolveRootId(
  db: DatabaseSync,
  id: string,
  firstParent: string | null,
): string {
  let rootId = id;
  let parentId = firstParent;
  const guard = new Set<string>([id]);
  const parentOf = db.prepare('SELECT parent_id FROM session WHERE id = ?');
  while (parentId) {
    if (guard.has(parentId)) return id;
    const row = parentOf.get(parentId) as { parent_id: string | null } | undefined;
    if (!row) break;
    guard.add(parentId);
    rootId = parentId;
    parentId = row.parent_id == null ? null : String(row.parent_id);
  }
  return rootId;
}

export function readSession(dbPath: string, sessionId: string): OpencodeRawSession | null {
  if (!existsSync(dbPath)) return null;
  return readSharedCopy(dbPath, (db) => {
    const s = db
      .prepare('SELECT id, directory, title, parent_id FROM session WHERE id = ?')
      .get(sessionId) as
      | { id: string; directory: string | null; title: string | null; parent_id: string | null }
      | undefined;
    if (!s) return null;

    const messages = (
      db
        .prepare('SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id')
        .all(sessionId) as { id: string; data: string }[]
    ).map((m) => ({ id: String(m.id), data: String(m.data) }));

    const partRows = db
      .prepare('SELECT message_id AS mid, data FROM part WHERE session_id = ? ORDER BY time_created, id')
      .all(sessionId) as { mid: string; data: string }[];
    const partsByMessage = new Map<string, string[]>();
    for (const p of partRows) {
      const list = partsByMessage.get(String(p.mid)) ?? [];
      list.push(String(p.data));
      partsByMessage.set(String(p.mid), list);
    }

    const id = String(s.id);
    const parentId = s.parent_id == null ? null : String(s.parent_id);
    return {
      id,
      directory: String(s.directory ?? ''),
      title: String(s.title ?? ''),
      parentId,
      rootId: parentId ? resolveRootId(db, id, parentId) : id,
      messages,
      partsByMessage,
    };
  });
}
