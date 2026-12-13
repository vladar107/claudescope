import { MAX_SEGMENT_BYTES, isSegmentId, type ManifestFile } from './format.js';

export const COMPACT_SLACK = 16;

export const GC_GRACE_MS = 24 * 60 * 60 * 1000;

export type FilePlan =
  | { kind: 'carry' }
  | { kind: 'append'; offset: number; startIndex: number }
  | { kind: 'rewrite' };

export function isUnchanged(prev: ManifestFile, stat: { size: number; mtimeMs: number }): boolean {
  return prev.size === stat.size && prev.mtimeMs === stat.mtimeMs;
}

export function needsCompaction(segmentCount: number, size: number): boolean {
  return segmentCount > Math.ceil(size / MAX_SEGMENT_BYTES) + COMPACT_SLACK;
}

export function splitRanges(start: number, end: number, max = MAX_SEGMENT_BYTES): { start: number; end: number }[] {
  if (!(max > 0) || start > end) throw new RangeError(`Invalid range [${start}, ${end}) with max ${max}`);
  const ranges: { start: number; end: number }[] = [];
  for (let s = start; s < end; s += max) ranges.push({ start: s, end: Math.min(s + max, end) });
  return ranges;
}

export function planFile(
  prev: ManifestFile | undefined,
  cur: { size: number; prefixSha256: string | undefined },
): FilePlan {
  if (!prev || cur.prefixSha256 === undefined || cur.prefixSha256 !== prev.sha256) return { kind: 'rewrite' };
  if (cur.size === prev.size) return { kind: 'carry' };
  if (cur.size < prev.size) return { kind: 'rewrite' };
  const count = prev.segments.length + splitRanges(prev.size, cur.size).length;
  if (needsCompaction(count, cur.size)) return { kind: 'rewrite' };
  return { kind: 'append', offset: prev.size, startIndex: prev.segments.length };
}

export function segmentRanges(plan: FilePlan, size: number): { index: number; start: number; end: number }[] {
  if (plan.kind === 'carry') return [];
  const [offset, first] = plan.kind === 'append' ? [plan.offset, plan.startIndex] : [0, 0];
  return splitRanges(offset, size).map((r, i) => ({ index: first + i, ...r }));
}

export function dropCollisions(files: ManifestFile[]): { kept: ManifestFile[]; dropped: ManifestFile[] } {
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  const kept: ManifestFile[] = [];
  const dropped: ManifestFile[] = [];
  for (const f of files) {
    const fileKey = `${f.agent}/${f.root}/${f.relPath}`.normalize('NFC').toLowerCase();
    const dirs: string[] = [];
    const relStart = `${f.agent}/${f.root}/`.length;
    for (let cut = fileKey.indexOf('/', relStart); cut >= 0; cut = fileKey.indexOf('/', cut + 1)) {
      dirs.push(fileKey.slice(0, cut));
    }
    if (seenFiles.has(fileKey) || seenDirs.has(fileKey) || dirs.some((d) => seenFiles.has(d))) {
      dropped.push(f);
      continue;
    }
    seenFiles.add(fileKey);
    for (const d of dirs) seenDirs.add(d);
    kept.push(f);
  }
  return { kept, dropped };
}

export type GcState = Record<string, { firstUnreferencedAt: number; sightings: number }>;

export function retireSegments(state: GcState, prevIds: Iterable<string>, nextIds: Set<string>, now: number): GcState {
  const next: GcState = { ...state };
  for (const id of prevIds) {
    if (!nextIds.has(id) && !Object.hasOwn(next, id)) next[id] = { firstUnreferencedAt: now, sightings: 0 };
  }
  return next;
}

export function observePass(
  state: GcState,
  referenced: Set<string>,
  now: number,
  listedIds?: Iterable<string>,
): GcState {
  const next: GcState = {};
  for (const [id, entry] of Object.entries(state)) {
    if (!referenced.has(id)) next[id] = { ...entry, sightings: entry.sightings + 1 };
  }
  for (const id of listedIds ?? []) {
    if (isSegmentId(id) && !referenced.has(id) && !Object.hasOwn(state, id)) {
      next[id] = { firstUnreferencedAt: now, sightings: 1 };
    }
  }
  return next;
}

export function dueForDeletion(
  state: GcState,
  referenced: Set<string>,
  now: number,
  opts: { nonceVerified: boolean; graceMs?: number },
): string[] {
  if (!opts.nonceVerified) return [];
  const grace = opts.graceMs ?? GC_GRACE_MS;
  return Object.entries(state)
    .filter(([id, e]) => !referenced.has(id) && e.sightings >= 2 && now - e.firstUnreferencedAt >= grace)
    .map(([id]) => id);
}

export function forgetDeleted(state: GcState, ids: Iterable<string>): GcState {
  const next: GcState = { ...state };
  for (const id of ids) delete next[id];
  return next;
}
