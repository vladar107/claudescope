import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { connectorById, connectors } from '../connectors/registry.js';
import type { SourceRoot, SyncFiles } from '../connectors/types.js';
import { storedPath } from '../data/kept/links.js';
import { open } from './envelope.js';
import { entryKey, newSegmentId, segmentAad, segmentKey, type Manifest, type ManifestFile, type ManifestSegment } from './format.js';
import { sha256Hex } from './s3.js';
import { packSegment, unpackSegment } from './segment.js';
import {
  assertCommittable,
  commitManifest,
  differs,
  nextManifest,
  putSegment,
  type MoveSource,
  type Pass,
  type ReleasedProjects,
} from './upload-pass.js';
import { dropCollisions, splitRanges } from './upload-plan.js';
import { previousSharedContent, transcriptProjects } from './upload-select.js';
import { loadUploadState, type UploadState } from './upload-state.js';

const COPY_CONCURRENCY = 4;
const RECEIVE_ATTEMPTS = 3;

type SharedContent = Map<string, string>;

type Owners = ReadonlyMap<string, ReadonlySet<string>>;

/** Goes before the commit that adds the files: after a crash, nothing else tells the projects of a file that is gone. */
export function noteOwners(state: UploadState, found: Owners): void {
  for (const [key, cwds] of found) state.owners[key] = [...cwds].sort();
}

/** Brings the record in line with the manifest. */
export function recordOwners(state: UploadState, found: Owners): void {
  const owners: UploadState['owners'] = {};
  for (const f of state.manifest?.files ?? []) {
    const key = entryKey(f);
    const now = found.get(key);
    const cwds = now ? [...now].sort() : state.owners[key];
    if (cwds) owners[key] = cwds;
  }
  state.owners = owners;
}

interface SharedFile {
  sync: SyncFiles;
  root: SourceRoot;
  path: string;
  entry: ManifestFile;
}

interface Attribution {
  /** Undefined when nothing tells the projects of the file. '' stands for a session without a project. */
  ownersOf(file: ManifestFile): readonly string[] | undefined;
  pathOf(file: ManifestFile): string | undefined;
  /** Files that hold lines of several sessions, by entry key. */
  shared: Map<string, SharedFile>;
}

/** `relevant` saves reading the other transcripts for the files that belong to them. */
async function attribute(
  manifest: Manifest,
  state: UploadState,
  machineId: string,
  relevant: (cwd: string) => boolean,
): Promise<Attribution> {
  const roots = new Map<string, { sync: SyncFiles; root: SourceRoot }>();
  for (const c of connectors) {
    if (c.sync) for (const root of c.roots()) roots.set(`${c.id}/${root.name}`, { sync: c.sync, root });
  }
  const pathOf = (f: ManifestFile): string | undefined => {
    const at = roots.get(`${f.agent}/${f.root}`);
    return at && join(at.root.path, ...f.relPath.split('/'));
  };
  const fileAt = new Map<string, ManifestFile>();
  for (const f of manifest.files) {
    const path = pathOf(f);
    if (path !== undefined) fileAt.set(path, f);
  }

  const shared: Attribution['shared'] = new Map();
  for (const { sync, root } of roots.values()) {
    for (const path of sync.sharedPaths(root)) {
      const entry = fileAt.get(path);
      if (entry) shared.set(entryKey(entry), { sync, root, path, entry });
    }
  }

  const owners = new Map<string, readonly string[]>();
  for (const row of await transcriptProjects(machineId)) {
    const file = fileAt.get(row.path);
    if (!file || file.agent !== row.agent) continue;
    owners.set(entryKey(file), row.projects);
    // Without a record, the files beside a transcript have no project but this one.
    if (!row.projects.some(relevant) && state.owners[entryKey(file)]) continue;
    const { sync, root } = roots.get(`${file.agent}/${file.root}`)!;
    let companions: string[] = [];
    try {
      companions = sync.companions(row.path, root);
    } catch {}
    for (const companion of companions) {
      const beside = fileAt.get(companion);
      if (!beside) continue;
      const key = entryKey(beside);
      owners.set(key, [...new Set([...(owners.get(key) ?? []), ...row.projects])]);
    }
  }
  return {
    ownersOf: (f) => owners.get(entryKey(f)) ?? state.owners[entryKey(f)],
    pathOf,
    shared,
  };
}

/** `path` is the one in the index, and the agent can have moved the file. */
const statStored = (agent: string, path: string) => lstat(storedPath(connectorById(agent), path));

async function isGone(agent: string, path: string | undefined): Promise<boolean> {
  if (path === undefined) return true;
  try {
    await statStored(agent, path);
    return false;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

const sameRoot = (a: ManifestFile, b: ManifestFile): boolean => a.agent === b.agent && a.root === b.root;

const isCurrent = (held: ManifestFile | undefined, file: ManifestFile): boolean =>
  held !== undefined && (held.sha256 === file.sha256 || held.mtimeMs >= file.mtimeMs);

/** An agent can rewrite a file with an older time. The copy of what is on disk counts then. */
async function matchesDisk(agent: string, path: string | undefined, copies: (ManifestFile | undefined)[]): Promise<boolean> {
  if (path === undefined || copies.some((copy) => !copy)) return false;
  const st = await statStored(agent, path).catch(() => null);
  return st !== null && copies.every((copy) => copy!.size === st.size && copy!.mtimeMs === st.mtimeMs);
}

async function uploadBytes(pass: Pass, entry: ManifestFile, bytes: Buffer): Promise<ManifestFile> {
  const segments: ManifestSegment[] = [];
  for (const [index, { start, end }] of splitRanges(0, bytes.length).entries()) {
    segments.push(await uploadSegment(pass, bytes.subarray(start, end), index));
  }
  return { ...entry, size: bytes.length, sha256: sha256Hex(bytes), segments };
}

async function uploadSegment(pass: Pass, plain: Buffer, index: number): Promise<ManifestSegment> {
  const { body, compression } = await packSegment(plain, pass.opts.compress);
  const id = await putSegment(pass, body, newSegmentId(), index);
  return { id, size: plain.length, sha256: sha256Hex(plain), ...(compression ? { compression } : {}) };
}

class SourceReadError extends Error {}

async function fromSource<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    throw new SourceReadError('a storage that a project leaves could not be read', { cause });
  }
}

async function copyFile(pass: Pass, source: MoveSource, file: ManifestFile): Promise<ManifestFile> {
  const segments: ManifestSegment[] = [];
  for (const [index, seg] of file.segments.entries()) {
    pass.opts.signal?.throwIfAborted();
    const plain = await fromSource(async () => {
      const res = await source.client.getObject(segmentKey(pass.machineId, seg.id));
      if (res.status !== 'ok') throw new Error(`a segment GET answered ${res.status}`);
      return unpackSegment(open(source.keys.encKey, res.body, segmentAad(pass.machineId, seg.id, index)), seg);
    });
    segments.push(await uploadSegment(pass, plain, index));
  }
  return { ...file, segments };
}

/** Uploads what only the storage that a project leaves still has, such as files that are gone from this machine. */
export async function receiveMoved(
  pass: Pass,
  selected: ReadonlyMap<string, unknown>,
  content: SharedContent,
): Promise<void> {
  for (const source of pass.opts.receive ?? []) {
    pass.opts.signal?.throwIfAborted();
    const seq = (): number | undefined => loadUploadState(source.statePath).manifest?.seq;
    for (let tries = 1; ; tries++) {
      const before = seq();
      try {
        await receiveFrom(pass, source, selected, content);
        break;
      } catch (err) {
        if (!(err instanceof SourceReadError)) throw err;
        // A push to the old storage can delete a segment while it is read here.
        if (tries < RECEIVE_ATTEMPTS && seq() !== before) continue;
        pass.result.sourceError ??= err.cause;
        break;
      }
    }
  }
}

async function receiveFrom(
  pass: Pass,
  source: MoveSource,
  selected: ReadonlyMap<string, unknown>,
  content: SharedContent,
): Promise<void> {
  const { opts, machineId, store } = pass;
  const mine = new Set(opts.projects);
  const theirs = loadUploadState(source.statePath);
  const from = theirs.manifest;
  if (!from) return;
  if (![...from.projects.map((p) => p.cwd), ...Object.values(theirs.owners).flat()].some((cwd) => mine.has(cwd))) return;

  const { ownersOf, pathOf, shared } = await attribute(from, theirs, machineId, (cwd) => mine.has(cwd));
  const prev = store.state.manifest;
  const held = new Map((prev?.files ?? []).map((f) => [entryKey(f), f]));
  const wanted: ManifestFile[] = [];
  for (const f of from.files) {
    const owners = shared.has(entryKey(f)) ? undefined : ownersOf(f);
    if (!owners?.length || !owners.every((cwd) => mine.has(cwd)) || isCurrent(held.get(entryKey(f)), f)) continue;
    // A file that the index does not have is never selected, so its upload is all that can move.
    if (!selected.has(entryKey(f)) || (await isGone(f.agent, pathOf(f)))) wanted.push(f);
  }
  if (wanted.length === 0) return;

  const wantedKeys = new Set(wanted.map(entryKey));
  const rest = (prev?.files ?? []).filter((f) => !wantedKeys.has(entryKey(f)));
  const projects = [...new Set([...(prev?.projects ?? []).map((p) => p.cwd), ...wanted.flatMap((f) => [...ownersOf(f)!])])];
  const manifestOf = (files: ManifestFile[]): Manifest =>
    nextManifest(pass, prev, dropCollisions(files).kept, projects.map((cwd) => ({ cwd })));
  assertCommittable(manifestOf([...rest, ...wanted]), opts);

  // Read first: without its lines in a shared file, a session would lose its title or its project.
  const sharedTexts: { file: SharedFile; text: string }[] = [];
  const paths = (files: ManifestFile[]): string[] => files.map(pathOf).filter((p) => p !== undefined);
  for (const [key, file] of shared) {
    const received = wanted.filter((f) => sameRoot(f, file.entry));
    if (received.length === 0) continue;
    const theirText = await fromSource(() =>
      previousSharedContent({ client: source.client, keys: source.keys, machineId, state: theirs, signal: opts.signal }, file.entry),
    );
    const lines = file.sync.filterShared(file.path, theirText, paths(received), file.root);
    if (lines === '') continue;
    const own = held.get(key);
    const ownText = own ? await ownSharedText(pass, own, content) : '';
    const others = paths(rest.filter((f) => sameRoot(f, file.entry)));
    sharedTexts.push({ file, text: lines + file.sync.filterShared(file.path, ownText, others, file.root) });
  }

  store.state.interrupted = true;
  store.save();
  const added: ManifestFile[] = [];
  let failure: { error: unknown } | undefined;
  let next = 0;
  const lane = async (): Promise<void> => {
    while (!failure && next < wanted.length) {
      try {
        added.push(await copyFile(pass, source, wanted[next++]!));
        pass.result.filesUploaded++;
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(COPY_CONCURRENCY, wanted.length) }, lane));
  if (failure && !(failure.error instanceof SourceReadError)) throw failure.error;

  if (added.length > 0) {
    const replaced = new Map<string, ManifestFile>();
    for (const { file, text } of sharedTexts) {
      const key = entryKey(file.entry);
      replaced.set(key, await uploadBytes(pass, held.get(key) ?? file.entry, Buffer.from(text, 'utf8')));
      content.set(key, text);
    }
    const addedKeys = new Set(added.map(entryKey));
    const files = (prev?.files ?? []).filter((f) => !addedKeys.has(entryKey(f)) && !replaced.has(entryKey(f)));
    noteOwners(store.state, new Map(added.map((f) => [entryKey(f), new Set(ownersOf(f)!)])));
    await commitManifest(pass, prev, manifestOf([...files, ...replaced.values(), ...added]), [], failure !== undefined);
  }
  if (failure) throw failure.error;
}

async function ownSharedText(pass: Pass, entry: ManifestFile, content: SharedContent): Promise<string> {
  const known = content.get(entryKey(entry));
  if (known !== undefined && sha256Hex(Buffer.from(known, 'utf8')) === entry.sha256) return known;
  const { client, keys, signal } = pass.opts;
  return previousSharedContent({ client, keys, machineId: pass.machineId, state: pass.store.state, signal }, entry);
}

/** Drops the files of projects that upload to another storage now, once that storage holds them. */
export async function releaseMoved(
  pass: Pass,
  selected: ReadonlyMap<string, unknown>,
  content: SharedContent,
): Promise<void> {
  const { state } = pass.store;
  const prev = state.manifest;
  const release: ReleasedProjects = (prev && pass.opts.release?.()) ?? new Map();
  if (release.size === 0 || !prev) return;
  // A file that is not selected can belong to another project than when it was uploaded.
  const known = [...prev.projects.map((p) => p.cwd), ...Object.values(state.owners).flat()];
  if (!known.some((cwd) => release.has(cwd)) && prev.files.every((f) => selected.has(entryKey(f)))) return;

  const { ownersOf, pathOf, shared } = await attribute(prev, state, pass.machineId, (cwd) => release.has(cwd));
  const heldBy = new Map<Manifest, Map<string, ManifestFile>>();
  const holds = (cwd: string, key: string): ManifestFile | undefined => {
    const manifest = release.get(cwd)?.manifest;
    if (!manifest) return undefined;
    let files = heldBy.get(manifest);
    if (!files) heldBy.set(manifest, (files = new Map(manifest.files.map((f) => [entryKey(f), f]))));
    return files.get(key);
  };

  const dropped = new Set<string>();
  let unknownFiles = 0;
  for (const f of prev.files) {
    const key = entryKey(f);
    if (shared.has(key)) continue;
    const owners = ownersOf(f);
    if (!owners) {
      unknownFiles++;
      continue;
    }
    if (owners.length === 0) continue;
    const copies = owners.map((cwd) => holds(cwd, key));
    if (copies.every((copy) => isCurrent(copy, f)) || (await matchesDisk(f.agent, pathOf(f), copies))) dropped.add(key);
  }

  const texts = new Map<string, string>();
  const paths = (files: ManifestFile[]): string[] => files.map(pathOf).filter((p) => p !== undefined);
  for (const [key, { sync, root, path, entry }] of shared) {
    const inRoot = prev.files.filter((f) => sameRoot(f, entry) && !shared.has(entryKey(f)));
    if (!inRoot.some((f) => dropped.has(entryKey(f)))) continue;
    const text = await ownSharedText(pass, entry, content);
    for (const f of inRoot) {
      const fileKey = entryKey(f);
      if (!dropped.has(fileKey) || holds(ownersOf(f)![0]!, key)) continue;
      if (sync.filterShared(path, text, paths([f]), root) !== '') dropped.delete(fileKey);
    }
    const staying = paths(inRoot.filter((f) => !dropped.has(entryKey(f))));
    const kept = sync.filterShared(path, text, staying, root);
    if (kept !== text) texts.set(key, kept);
  }

  const left = new Map<string, { filesLeft: number; sharedFiles: number }>();
  for (const f of prev.files) {
    const key = entryKey(f);
    if (dropped.has(key) || shared.has(key)) continue;
    const owners = ownersOf(f) ?? [];
    const together = new Set(owners.map((cwd) => release.get(cwd)?.storage)).size > 1;
    for (const cwd of owners) {
      if (!release.has(cwd)) continue;
      const count = left.get(cwd) ?? { filesLeft: 0, sharedFiles: 0 };
      left.set(cwd, { filesLeft: count.filesLeft + 1, sharedFiles: count.sharedFiles + (together ? 1 : 0) });
    }
  }
  pass.result.leaving = [...left].map(([cwd, count]) => ({ cwd, ...count }));

  const gone = prev.projects.filter((p) => release.get(p.cwd)?.reached && !left.has(p.cwd));
  if (dropped.size === 0 && gone.length === 0) return;
  const projects = prev.projects.filter((p) => !gone.includes(p));
  if (texts.size > 0) {
    state.interrupted = true;
    pass.store.save();
  }
  const files: ManifestFile[] = [];
  for (const f of prev.files) {
    const key = entryKey(f);
    if (dropped.has(key)) continue;
    const text = texts.get(key);
    if (text === undefined) files.push(f);
    else if (text !== '') files.push(await uploadBytes(pass, f, Buffer.from(text, 'utf8')));
  }
  const next = nextManifest(pass, prev, files, projects);
  if (!differs(next, prev)) return;
  // Saved with the pending manifest, so that a crash after the commit still leads to the deletion.
  for (const { cwd } of gone) state.moved[cwd] = { unknownFiles };
  await commitManifest(pass, prev, next, []);
  for (const [key, text] of texts) content.set(key, text);
  recordOwners(state, new Map());
  pass.expedite = true;
}

/** Projects that left the manifest, but may still have objects in the storage. */
export function unfinishedMoves(state: UploadState): string[] {
  const listed = new Set(state.manifest?.projects.map((p) => p.cwd));
  return Object.keys(state.moved).filter((cwd) => state.moved[cwd]!.at === undefined && !listed.has(cwd));
}
