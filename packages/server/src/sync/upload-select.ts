/**
 * What a sync push considers: the local transcripts of the opted projects,
 * their companions, and each synced root's shared files filtered down to the
 * uploaded sessions. Everything here runs before the push writes anything.
 */

import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CLAUDESCOPE_HOME } from '../config.js';
import { connectors } from '../connectors/registry.js';
import { isFileWithin, segmentsUnder } from '../connectors/sync-files.js';
import type { SourceRoot, SyncFiles } from '../connectors/types.js';
import { supportsSync } from '../data/agent-capabilities.js';
import { getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { open, type SyncKeys } from './envelope.js';
import { isSafeRelPath, segmentAad, segmentKey, type Manifest, type ManifestFile } from './format.js';
import { sha256Hex, type S3Client } from './s3.js';
import type { SkippedFile } from './upload.js';
import type { UploadState } from './upload-state.js';

/**
 * A shared file's previously uploaded copy, which keeps the lines of
 * turned-off sessions, could not be read back from the bucket. Pushing
 * without it would drop those lines, and filtering the local file instead
 * would upload their new content, so nothing was written.
 */
export class PreviousSharedFileError extends Error {
  constructor(relPath: string, detail: string, options?: { cause?: unknown }) {
    super(
      `Could not read back the uploaded copy of shared file ${relPath} (${detail}); nothing was uploaded`,
      options,
    );
    this.name = 'PreviousSharedFileError';
  }
}

type Source = { kind: 'disk'; path: string } | { kind: 'memory'; bytes: Buffer; mtimeMs: number };

export interface Candidate {
  key: string;
  agent: string;
  root: SourceRoot;
  relPath: string;
  source: Source;
}

interface Selection {
  candidates: Map<string, Candidate>;
  projectsWithEntries: Set<string>;
  /** Plaintext of each shared file this push knows: the new filtered copy, or the previous one read back. */
  sharedContent: Map<string, string>;
}

interface SelectContext {
  client: S3Client;
  keys: SyncKeys;
  machineId: string;
  projects: string[];
  prev: Manifest | undefined;
  state: UploadState;
  skipped: SkippedFile[];
  signal: AbortSignal | undefined;
}

/** A manifest entry's identity: `<agent>/<root>/<relPath>`. */
export const entryKey = (f: { agent: string; root: string; relPath: string }): string =>
  `${f.agent}/${f.root}/${f.relPath}`;

/**
 * The files this push considers: the local transcripts of the opted projects
 * (by session root, so subagent files follow their parent), their companions,
 * and the filtered shared files of each synced root.
 */
export async function select(ctx: SelectContext): Promise<Selection> {
  const { projects, prev, skipped } = ctx;
  const candidates = new Map<string, Candidate>();
  const projectsWithEntries = new Set<string>();
  const sharedContent = new Map<string, string>();
  const synced = new Map<string, { sync: SyncFiles; roots: SourceRoot[] }>();
  for (const c of connectors) {
    if (supportsSync(c.id) && c.sync) synced.set(c.id, { sync: c.sync, roots: c.roots() });
  }
  const stateDir = realOrSelf(CLAUDESCOPE_HOME);
  /** Selected transcript paths per `<agent>/<root>`. */
  const selectedByRoot = new Map<string, string[]>();

  const add = (agent: string, roots: SourceRoot[], path: string, source: Source): Candidate | undefined => {
    const located = locate(roots, path, stateDir);
    if (!located) return undefined;
    if ('unsafe' in located) {
      skipped.push({ relPath: located.relPath, agent, reason: 'outside-root' });
      return undefined;
    }
    const key = entryKey({ agent, root: located.root.name, relPath: located.relPath });
    const existing = candidates.get(key);
    if (existing) return existing;
    const c: Candidate = { key, agent, root: located.root, relPath: located.relPath, source };
    candidates.set(key, c);
    return c;
  };

  for (const row of await selectTranscripts(ctx.machineId, projects)) {
    const s = synced.get(row.agent);
    if (!s) continue;
    if (!row.allOpted) {
      // Rows of a session outside the opted projects share this file: uploading it would leak them.
      const located = locate(s.roots, row.path, stateDir);
      if (located) skipped.push({ relPath: located.relPath, agent: row.agent, reason: 'mixed-projects' });
      continue;
    }
    const c = add(row.agent, s.roots, row.path, { kind: 'disk', path: row.path });
    if (!c) continue;
    for (const cwd of row.projects) projectsWithEntries.add(cwd);
    const rootKey = `${row.agent}/${c.root.name}`;
    let list = selectedByRoot.get(rootKey);
    if (!list) selectedByRoot.set(rootKey, (list = []));
    list.push(row.path);
    let companions: string[];
    try {
      companions = s.sync.companions(row.path, c.root);
    } catch {
      companions = [];
    }
    for (const companion of companions) add(row.agent, [c.root], companion, { kind: 'disk', path: companion });
  }

  const prevByKey = new Map((prev?.files ?? []).map((f) => [entryKey(f), f]));
  for (const [agent, s] of synced) {
    for (const root of s.roots) {
      const selectedNow = selectedByRoot.get(`${agent}/${root.name}`) ?? [];
      const listed = (prev?.files ?? []).filter((f) => f.agent === agent && f.root === root.name);
      if (selectedNow.length === 0 && listed.length === 0) continue;
      let shared: string[];
      try {
        shared = s.sync.sharedFiles(root);
      } catch {
        continue;
      }
      if (shared.length === 0) continue;
      const notSticky = new Set([...selectedNow, ...shared]);
      const stickyOnly = listed
        .map((f) => join(root.path, ...f.relPath.split('/')))
        .filter((p) => !notSticky.has(p));
      for (const sharedPath of shared) {
        const located = locate([root], sharedPath, stateDir);
        if (!located || 'unsafe' in located) continue;
        const key = entryKey({ agent, root: root.name, relPath: located.relPath });
        let content: string;
        let mtimeMs: number;
        try {
          mtimeMs = (await stat(sharedPath)).mtimeMs;
          content = await readFile(sharedPath, 'utf8');
        } catch {
          skipped.push({ relPath: located.relPath, agent, reason: 'unreadable' });
          continue;
        }
        // Turned-off sessions keep exactly the lines last uploaded for them;
        // only the sessions selected now are read from the local file.
        const prevEntry = prevByKey.get(key);
        let sticky = '';
        if (prevEntry && stickyOnly.length > 0) {
          const previous = await previousSharedContent(ctx, prevEntry);
          sharedContent.set(key, previous);
          sticky = s.sync.filterShared(sharedPath, previous, stickyOnly, root);
          if (sticky !== '' && !sticky.endsWith('\n')) sticky += '\n';
        }
        const current = selectedNow.length > 0 ? s.sync.filterShared(sharedPath, content, selectedNow, root) : '';
        const filtered = sticky + current;
        if (filtered === '') continue;
        sharedContent.set(key, filtered);
        add(agent, [root], sharedPath, { kind: 'memory', bytes: Buffer.from(filtered, 'utf8'), mtimeMs });
      }
    }
  }
  return { candidates, projectsWithEntries, sharedContent };
}

interface TranscriptRow {
  path: string;
  agent: string;
  /** Every session with rows in the file belongs to an opted project. */
  allOpted: boolean;
  /** The opted projects among them. */
  projects: string[];
}

/**
 * This machine's indexed files holding rows of at least one opted project's
 * session. A file is attributed through every session its events carry, not
 * `files.session_id` (one arbitrary session of the file), so a file that
 * also holds another project's session is recognised.
 */
async function selectTranscripts(machineId: string, projects: string[]): Promise<TranscriptRow[]> {
  if (projects.length === 0) return [];
  const opted = `COALESCE(s.project_cwd IN (${projects.map(sqlString).join(', ')}), false)`;
  const rows = await queryRows(
    await getConnection(),
    `WITH local_files AS (
       SELECT path, connector_id FROM files WHERE machine_id = ${sqlString(machineId)}
     ),
     file_sessions AS (
       SELECT DISTINCT e.file_path, e.session_id
         FROM events e JOIN local_files l ON l.path = e.file_path
     )
     SELECT l.path, l.connector_id,
            bool_and(${opted}) AS all_opted,
            to_json(list(DISTINCT s.project_cwd) FILTER (WHERE ${opted})) AS opted_projects
       FROM local_files l
       JOIN file_sessions fs ON fs.file_path = l.path
       LEFT JOIN sessions s ON s.id = fs.session_id
      GROUP BY l.path, l.connector_id
     HAVING bool_or(${opted})
      ORDER BY l.path`,
  );
  return rows.map((r) => ({
    path: String(r.path),
    agent: String(r.connector_id ?? ''),
    allOpted: r.all_opted === true,
    projects: (JSON.parse(String(r.opted_projects ?? '[]')) as unknown[]).filter(
      (p): p is string => typeof p === 'string',
    ),
  }));
}

/**
 * The plaintext of a shared file's previous manifest entry: from the push
 * state when it still matches the entry, else read back from the bucket and
 * verified segment by segment. Any failure throws {@link PreviousSharedFileError}.
 */
async function previousSharedContent(ctx: SelectContext, entry: ManifestFile): Promise<string> {
  const cached = ctx.state.sharedCache[entryKey(entry)];
  if (cached && cached.sha256 === entry.sha256 && sha256Hex(Buffer.from(cached.content, 'utf8')) === entry.sha256) {
    return cached.content;
  }
  const parts: Buffer[] = [];
  for (const [index, seg] of entry.segments.entries()) {
    ctx.signal?.throwIfAborted();
    let res;
    try {
      res = await ctx.client.getObject(segmentKey(ctx.machineId, seg.id));
    } catch (err) {
      throw new PreviousSharedFileError(entry.relPath, 'segment read failed', { cause: err });
    }
    if (res.status !== 'ok') throw new PreviousSharedFileError(entry.relPath, 'a segment is missing');
    let bytes: Buffer;
    try {
      bytes = open(ctx.keys.encKey, res.body, segmentAad(ctx.machineId, seg.id, index));
    } catch {
      throw new PreviousSharedFileError(entry.relPath, 'a segment does not decrypt');
    }
    if (bytes.length !== seg.size || sha256Hex(bytes) !== seg.sha256) {
      throw new PreviousSharedFileError(entry.relPath, 'a segment does not match the manifest');
    }
    parts.push(bytes);
  }
  const whole = Buffer.concat(parts);
  if (whole.length !== entry.size || sha256Hex(whole) !== entry.sha256) {
    throw new PreviousSharedFileError(entry.relPath, 'the file does not match the manifest');
  }
  return whole.toString('utf8');
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The root `path` lies strictly under (the most specific one) and its
 * manifest relPath. Undefined when it is under none; `unsafe` when it is, but
 * resolves outside that root (a symlink), into the state dir where mirrors
 * live, or to a relPath a reader would refuse.
 */
function locate(
  roots: SourceRoot[],
  path: string,
  realStateDir: string,
): { root: SourceRoot; relPath: string } | { unsafe: true; relPath: string } | undefined {
  let best: { root: SourceRoot; segs: string[] } | undefined;
  for (const root of roots) {
    const segs = segmentsUnder(root.path, path);
    if (segs && (!best || root.path.length > best.root.path.length)) best = { root, segs };
  }
  if (!best) return undefined;
  const relPath = best.segs.join('/');
  if (
    !isSafeRelPath(relPath) ||
    !isFileWithin(best.root.path, path) ||
    segmentsUnder(CLAUDESCOPE_HOME, path) !== null ||
    segmentsUnder(realStateDir, realOrSelf(path)) !== null
  ) {
    return { unsafe: true, relPath };
  }
  return { root: best.root, relPath };
}
