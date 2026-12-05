/**
 * Pure decisions behind a sync push: what to do with each file (carry, append
 * a tail, or rewrite), which files to leave out of a manifest so the reader
 * accepts it, and when an unreferenced segment may be deleted. No I/O and no
 * clock reads; the push orchestrator supplies stats, hashes, and `now`.
 */

import { MAX_SEGMENT_BYTES, isSegmentId, type ManifestFile } from './format.js';

/** Segments a file may carry beyond its minimal count before it is rewritten. */
export const COMPACT_SLACK = 16;

/** How long a segment stays in the bucket after the manifest stops referencing it. */
export const GC_GRACE_MS = 24 * 60 * 60 * 1000;

export type FilePlan =
  /** Content is unchanged: keep the previous entry's segments (refresh its mtime). */
  | { kind: 'carry' }
  /** Upload bytes `[offset, size)` as new segments numbered from `startIndex`. */
  | { kind: 'append'; offset: number; startIndex: number }
  /** Upload the whole file as fresh segments numbered from 0. */
  | { kind: 'rewrite' };

/** Same size and mtime as the manifest entry: carry it without reading the file. */
export function isUnchanged(prev: ManifestFile, stat: { size: number; mtimeMs: number }): boolean {
  return prev.size === stat.size && prev.mtimeMs === stat.mtimeMs;
}

/** True when a file of `size` bytes holds so many segments that it should be rewritten. */
export function needsCompaction(segmentCount: number, size: number): boolean {
  return segmentCount > Math.ceil(size / MAX_SEGMENT_BYTES) + COMPACT_SLACK;
}

/**
 * Consecutive ranges of at most `max` bytes covering `[start, end)`; empty
 * when `start === end`.
 */
export function splitRanges(start: number, end: number, max = MAX_SEGMENT_BYTES): { start: number; end: number }[] {
  if (!(max > 0) || start > end) throw new RangeError(`Invalid range [${start}, ${end}) with max ${max}`);
  const ranges: { start: number; end: number }[] = [];
  for (let s = start; s < end; s += max) ranges.push({ start: s, end: Math.min(s + max, end) });
  return ranges;
}

/**
 * Decide how to upload a file that changed (or is new). `prefixSha256` is the
 * sha256 of the file's first `prev.size` bytes, undefined when there is no
 * previous entry or the file is now shorter. Only a grown file whose old
 * prefix still matches is appended to, and only while the result stays under
 * the compaction threshold.
 */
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

/**
 * The byte range and segment index of every segment a plan uploads. The index
 * is the segment's position in the file's final `segments` list and is bound
 * into its encryption AAD, so it must be exact.
 */
export function segmentRanges(plan: FilePlan, size: number): { index: number; start: number; end: number }[] {
  if (plan.kind === 'carry') return [];
  const [offset, first] = plan.kind === 'append' ? [plan.offset, plan.startIndex] : [0, 0];
  return splitRanges(offset, size).map((r, i) => ({ index: first + i, ...r }));
}

/**
 * Drop files whose paths collide under `parseManifest`'s rule (case- and
 * NFC-insensitive, or one file's path a directory prefix of another's), which
 * would make the reader reject the whole manifest. First occurrence wins;
 * `kept` preserves input order.
 */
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

/**
 * Segments this machine no longer references, keyed by segment id: when one
 * was first seen unreferenced and in how many passes since. Requiring two
 * sightings keeps a single pass after a forward clock jump from deleting
 * anything.
 */
export type GcState = Record<string, { firstUnreferencedAt: number; sightings: number }>;

/** At commit: record every segment the previous manifest referenced and the new one does not. */
export function retireSegments(state: GcState, prevIds: Iterable<string>, nextIds: Set<string>, now: number): GcState {
  const next: GcState = { ...state };
  for (const id of prevIds) {
    if (!nextIds.has(id) && !Object.hasOwn(next, id)) next[id] = { firstUnreferencedAt: now, sightings: 0 };
  }
  return next;
}

/**
 * Once per pass, after the current manifest is known: forget every id it
 * references, count a sighting for the rest, and adopt unreferenced ids from
 * an occasional LIST of this machine's `seg/` prefix (orphans of a push that
 * died before its manifest). Listed names that are not segment ids are ignored.
 */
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

/**
 * Segment ids safe to delete: unreferenced, seen in at least two passes, and
 * unreferenced for the grace period. Nothing is due until the install nonce
 * under this machine id has been verified as ours, since another install's
 * manifest may still reference these segments.
 */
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

/** Drop deleted segments from the state. */
export function forgetDeleted(state: GcState, ids: Iterable<string>): GcState {
  const next: GcState = { ...state };
  for (const id of ids) delete next[id];
  return next;
}
