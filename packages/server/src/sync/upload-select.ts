import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { CLAUDESCOPE_HOME } from '../config.js';
import { connectors } from '../connectors/registry.js';
import { isFileWithin, segmentsUnder } from '../connectors/sync-files.js';
import type { AgentConnector, CompressedFile, SourceRoot, SyncFiles } from '../connectors/types.js';
import { storedPath } from '../data/kept/links.js';
import { getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { open, type SyncKeys } from './envelope.js';
import { entryKey, isSafeRelPath, segmentAad, segmentKey, type Manifest, type ManifestFile } from './format.js';
import { sha256Hex, type S3Client } from './s3.js';
import { unpackSegment } from './segment.js';
import type { SkippedFile } from './upload-pass.js';
import type { UploadState } from './upload-state.js';

export class PreviousSharedFileError extends Error {
  constructor(relPath: string, detail: string, options?: { cause?: unknown }) {
    super(
      `Could not read back the uploaded copy of shared file ${relPath} (${detail}); nothing was uploaded`,
      options,
    );
    this.name = 'PreviousSharedFileError';
  }
}

type Source =
  | { kind: 'disk'; path: string }
  | { kind: 'compressed'; file: CompressedFile }
  | { kind: 'memory'; bytes: Buffer; mtimeMs: number };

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
  sharedContent: Map<string, string>;
  /** The projects of each candidate that belongs to transcripts, by entry key. */
  owners: Map<string, Set<string>>;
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

export async function select(ctx: SelectContext): Promise<Selection> {
  const { projects, prev, skipped } = ctx;
  const candidates = new Map<string, Candidate>();
  const projectsWithEntries = new Set<string>();
  const sharedContent = new Map<string, string>();
  const owners = new Map<string, Set<string>>();
  const synced = new Map<string, { connector: AgentConnector; sync: SyncFiles; roots: SourceRoot[] }>();
  for (const c of connectors) {
    if (c.sync) synced.set(c.id, { connector: c, sync: c.sync, roots: c.roots() });
  }
  const stateDir = realOrSelf(CLAUDESCOPE_HOME);
  const selectedByRoot = new Map<string, string[]>();

  const add = (agent: string, roots: SourceRoot[], path: string, source: Source, onDisk = path): Candidate | undefined => {
    const located = locate(roots, path, stateDir, onDisk);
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
    const stored = storedPath(s.connector, row.path);
    const compressed = s.connector.compressedFile?.(row.path);
    if (!row.allOpted) {
      const located = locate(s.roots, row.path, stateDir, stored);
      if (located) skipped.push({ relPath: located.relPath, agent: row.agent, reason: 'mixed-projects' });
      continue;
    }
    // One that is compressed right now must not be uploaded as the plain file. It is then skipped as unreadable.
    const plain = join(dirname(stored), basename(row.path));
    const own = (candidate: Candidate): void => {
      const cwds = owners.get(candidate.key) ?? new Set();
      for (const cwd of row.projects) cwds.add(cwd);
      owners.set(candidate.key, cwds);
    };
    const c = add(
      row.agent,
      s.roots,
      row.path,
      compressed ? { kind: 'compressed', file: compressed } : { kind: 'disk', path: plain },
      stored,
    );
    if (!c) continue;
    own(c);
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
    for (const companion of companions) {
      const added = add(row.agent, [c.root], companion, { kind: 'disk', path: companion });
      if (added) own(added);
    }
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
        const made = s.sync.madeShared?.(sharedPath, root);
        const onDisk = made?.from ?? sharedPath;
        const located = locate([root], sharedPath, stateDir, onDisk, made ? dirname(made.from) : root.path);
        if (!located || 'unsafe' in located) continue;
        const key = entryKey({ agent, root: root.name, relPath: located.relPath });
        let content: string;
        let mtimeMs: number;
        try {
          mtimeMs = (await stat(onDisk)).mtimeMs;
          content = made ? made.text() : await readFile(sharedPath, 'utf8');
        } catch {
          skipped.push({ relPath: located.relPath, agent, reason: 'unreadable' });
          continue;
        }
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
        const source: Source = { kind: 'memory', bytes: Buffer.from(filtered, 'utf8'), mtimeMs };
        candidates.set(key, { key, agent, root, relPath: located.relPath, source });
      }
    }
  }
  return { candidates, projectsWithEntries, sharedContent, owners };
}

interface TranscriptRow {
  path: string;
  agent: string;
  allOpted: boolean;
  projects: string[];
}

/** The projects of every transcript of this machine, by path. '' stands for a session without one. */
export async function transcriptProjects(machineId: string): Promise<{ path: string; agent: string; projects: string[] }[]> {
  const rows = await queryRows(
    await getConnection(),
    `SELECT l.path, l.connector_id, to_json(list(DISTINCT COALESCE(s.project_cwd, ''))) AS projects
       FROM (SELECT path, connector_id FROM files WHERE machine_id = ${sqlString(machineId)}) l
       JOIN (SELECT DISTINCT file_path, session_id FROM events) e ON e.file_path = l.path
       LEFT JOIN sessions s ON s.id = e.session_id
      GROUP BY l.path, l.connector_id
      ORDER BY l.path`,
  );
  return rows.map((r) => ({
    path: String(r.path),
    agent: String(r.connector_id ?? ''),
    projects: JSON.parse(String(r.projects)) as string[],
  }));
}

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

export async function previousSharedContent(
  ctx: Pick<SelectContext, 'client' | 'keys' | 'machineId' | 'signal'> & { state: Pick<UploadState, 'sharedCache'> },
  entry: ManifestFile,
): Promise<string> {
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
    let body: Buffer;
    try {
      body = open(ctx.keys.encKey, res.body, segmentAad(ctx.machineId, seg.id, index));
    } catch {
      throw new PreviousSharedFileError(entry.relPath, 'a segment does not decrypt');
    }
    try {
      parts.push(await unpackSegment(body, seg));
    } catch {
      throw new PreviousSharedFileError(entry.relPath, 'a segment does not match the manifest');
    }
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

function locate(
  roots: SourceRoot[],
  path: string,
  realStateDir: string,
  onDisk = path,
  // An agent can keep a moved transcript in a folder beside the root.
  within = roots.some((root) => segmentsUnder(root.path, onDisk)) ? undefined : dirname(onDisk),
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
    !isFileWithin(within ?? best.root.path, onDisk) ||
    segmentsUnder(CLAUDESCOPE_HOME, path) !== null ||
    segmentsUnder(realStateDir, realOrSelf(onDisk)) !== null
  ) {
    return { unsafe: true, relPath };
  }
  return { root: best.root, relPath };
}
