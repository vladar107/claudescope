/**
 * Sync push decisions: tail appends and their segment indexes at the 8 MiB
 * boundary, when an append must become a rewrite, collision dropping that
 * matches the manifest reader, and the grace-period segment GC.
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_SEGMENT_BYTES,
  newSegmentId,
  parseManifest,
  type Manifest,
  type ManifestFile,
} from '../src/sync/format.js';
import {
  COMPACT_SLACK,
  GC_GRACE_MS,
  dropCollisions,
  dueForDeletion,
  forgetDeleted,
  observePass,
  planFile,
  retireSegments,
  segmentRanges,
  splitRanges,
  type GcState,
} from '../src/sync/upload-plan.js';

const MAX = MAX_SEGMENT_BYTES;
const H1 = '1'.repeat(64);
const H2 = '2'.repeat(64);

/** A manifest entry of `size` bytes split into `count` segments (the last takes the remainder). */
function entry(size: number, count: number, patch: Partial<ManifestFile> = {}): ManifestFile {
  const base = Math.floor(size / count);
  const segments = Array.from({ length: count }, (_, i) => ({
    id: newSegmentId(),
    size: i === count - 1 ? size - base * (count - 1) : base,
    sha256: H2,
  }));
  return {
    agent: 'claude-code',
    root: 'projects',
    relPath: 'p/s.jsonl',
    size,
    mtimeMs: 1,
    sha256: H1,
    segments,
    ...patch,
  };
}

function expectExactCover(ranges: { start: number; end: number }[], start: number, end: number) {
  expect(ranges[0]?.start ?? end).toBe(start);
  expect(ranges.at(-1)?.end ?? start).toBe(end);
  ranges.forEach((r, i) => {
    expect(r.end - r.start).toBeGreaterThan(0);
    expect(r.end - r.start).toBeLessThanOrEqual(MAX);
    if (i > 0) expect(r.start).toBe(ranges[i - 1]!.end);
  });
}

describe('planFile', () => {
  it('appends a multi-segment tail with indexes continuing after the previous segments', () => {
    const prev = entry(MAX - 10, 3);
    const size = 3 * MAX - 5;
    const plan = planFile(prev, { size, prefixSha256: H1 });
    expect(plan).toEqual({ kind: 'append', offset: MAX - 10, startIndex: 3 });
    const segs = segmentRanges(plan, size);
    expect(segs.map((s) => s.index)).toEqual([3, 4, 5]);
    expectExactCover(segs, MAX - 10, size);
  });

  it('splits exactly at the segment boundary', () => {
    expect(splitRanges(0, 2 * MAX)).toEqual([
      { start: 0, end: MAX },
      { start: MAX, end: 2 * MAX },
    ]);
    expect(splitRanges(0, 2 * MAX + 1)).toHaveLength(3);
    expect(splitRanges(MAX, MAX)).toEqual([]);
    expectExactCover(splitRanges(MAX - 1, 3 * MAX + 1), MAX - 1, 3 * MAX + 1);
  });

  it('rewrites from index 0 when the old prefix no longer matches', () => {
    const prev = entry(100, 2);
    const plan = planFile(prev, { size: MAX + 1, prefixSha256: H2 });
    expect(plan).toEqual({ kind: 'rewrite' });
    const segs = segmentRanges(plan, MAX + 1);
    expect(segs.map((s) => s.index)).toEqual([0, 1]);
    expectExactCover(segs, 0, MAX + 1);
  });

  it('rewrites a truncated file and a same-size edit; carries an mtime-only change', () => {
    const prev = entry(100, 1);
    expect(planFile(prev, { size: 50, prefixSha256: undefined })).toEqual({ kind: 'rewrite' });
    expect(planFile(prev, { size: 100, prefixSha256: H2 })).toEqual({ kind: 'rewrite' });
    expect(planFile(prev, { size: 100, prefixSha256: H1 })).toEqual({ kind: 'carry' });
    expect(segmentRanges({ kind: 'carry' }, 100)).toEqual([]);
  });

  it('turns an append into a rewrite once the segment count would pass the compaction threshold', () => {
    // A small file may hold 1 + COMPACT_SLACK segments.
    const limit = 1 + COMPACT_SLACK;
    expect(planFile(entry(100, limit - 1), { size: 101, prefixSha256: H1 }).kind).toBe('append');
    expect(planFile(entry(100, limit), { size: 101, prefixSha256: H1 }).kind).toBe('rewrite');
    // Growing to 2 segments' worth raises the limit by one, but the 2-segment tail adds two.
    expect(planFile(entry(100, limit - 1), { size: 2 * MAX - 50, prefixSha256: H1 }).kind).toBe('append');
    expect(planFile(entry(100, limit), { size: 2 * MAX - 50, prefixSha256: H1 }).kind).toBe('rewrite');
  });
});

describe('dropCollisions', () => {
  const file = (relPath: string, patch: Partial<ManifestFile> = {}): ManifestFile => ({
    agent: 'claude-code',
    root: 'projects',
    relPath,
    size: 0,
    mtimeMs: 1,
    sha256: H1,
    segments: [],
    ...patch,
  });
  const wrap = (files: ManifestFile[]): string =>
    JSON.stringify({
      formatVersion: 1,
      minReaderVersion: 1,
      seq: 1,
      writtenAt: '2026-12-05T10:00:00.000Z',
      machine: { id: '0f8fad5b-d9cb-469f-a165-70867728950e', name: 'm', installNonce: 'n', home: '/h' },
      projects: [],
      files,
    } satisfies Manifest);

  it('drops case, NFC, and directory-prefix collisions so the reader accepts the rest', () => {
    const composed = 'café/a.jsonl';
    const decomposed = 'café/a.jsonl';
    const files = [
      file('Proj/A.jsonl'),
      file('proj/a.jsonl'),
      file(composed),
      file(decomposed),
      file('dir'),
      file('dir/x.jsonl'),
      file('sub/y.jsonl'),
      file('SUB'),
      file('proj/a.jsonl', { root: 'other' }),
      file('proj/a.jsonl', { agent: 'codex' }),
      file('dirx'),
    ];
    expect(parseManifest(wrap(files)).status).toBe('invalid');

    const { kept, dropped } = dropCollisions(files);
    expect(kept.map((f) => `${f.agent}/${f.root}/${f.relPath}`)).toEqual([
      'claude-code/projects/Proj/A.jsonl',
      `claude-code/projects/${composed}`,
      'claude-code/projects/dir',
      'claude-code/projects/sub/y.jsonl',
      'claude-code/other/proj/a.jsonl',
      'codex/projects/proj/a.jsonl',
      'claude-code/projects/dirx',
    ]);
    expect(dropped.map((f) => f.relPath)).toEqual(['proj/a.jsonl', decomposed, 'dir/x.jsonl', 'SUB']);
    expect(parseManifest(wrap(kept)).status).toBe('ok');
  });
});

describe('segment GC', () => {
  const a = 'a'.repeat(32);
  const b = 'b'.repeat(32);
  const t0 = 1_000_000;
  const verified = { nonceVerified: true };

  /** Retire `a` at t0, then run passes at the given times with nothing referenced. */
  function retiredThenPasses(...times: number[]): GcState {
    let s = retireSegments({}, [a, b], new Set([b]), t0);
    for (const t of times) s = observePass(s, new Set([b]), t);
    return s;
  }

  it('waits for the grace period and two sightings', () => {
    expect(dueForDeletion(retiredThenPasses(t0 + 1, t0 + 2), new Set(), t0 + GC_GRACE_MS - 1, verified)).toEqual([]);
    // A forward clock jump: one pass already past the grace period is not enough.
    const jumped = t0 + 10 * GC_GRACE_MS;
    expect(dueForDeletion(retiredThenPasses(jumped), new Set(), jumped, verified)).toEqual([]);
    const s = retiredThenPasses(t0 + 1, t0 + GC_GRACE_MS);
    expect(dueForDeletion(s, new Set([b]), t0 + GC_GRACE_MS, verified)).toEqual([a]);
    expect(forgetDeleted(s, [a])).toEqual({});
  });

  it('never deletes a segment that is referenced again or before the install nonce is verified', () => {
    const late = t0 + 2 * GC_GRACE_MS;
    const s = retiredThenPasses(t0 + 1, late);
    expect(dueForDeletion(s, new Set(), late, { nonceVerified: false })).toEqual([]);
    expect(dueForDeletion(s, new Set([a]), late, verified)).toEqual([]);
    // Referenced again by a later manifest: dropped from the state, so the count restarts.
    const back = observePass(s, new Set([a]), late);
    expect(back).toEqual({});
    expect(dueForDeletion(back, new Set(), late + GC_GRACE_MS, verified)).toEqual([]);
  });

  it('keeps the first-unreferenced time when a segment is retired twice', () => {
    let s = retireSegments({}, [a], new Set(), t0);
    s = observePass(s, new Set(), t0 + 1);
    s = retireSegments(s, [a], new Set(), t0 + GC_GRACE_MS);
    expect(s[a]).toEqual({ firstUnreferencedAt: t0, sightings: 1 });
  });

  it('adopts listed orphan segments, ignoring non-segment names and referenced ids', () => {
    const orphan = 'c'.repeat(32);
    const listed = [orphan, a, 'manifest', 'C'.repeat(32), `${'c'.repeat(31)}`, '__proto__'];
    let s = observePass({}, new Set([a]), t0, listed);
    expect(s).toEqual({ [orphan]: { firstUnreferencedAt: t0, sightings: 1 } });
    // An orphan listed again is counted, not reset.
    s = observePass(s, new Set([a]), t0 + GC_GRACE_MS, listed);
    expect(dueForDeletion(s, new Set([a]), t0 + GC_GRACE_MS, verified)).toEqual([orphan]);
  });

  it('does not mutate its inputs', () => {
    const state: GcState = Object.freeze({ [a]: Object.freeze({ firstUnreferencedAt: t0, sightings: 1 }) });
    retireSegments(state, [b], new Set(), t0);
    observePass(state, new Set(), t0, [b]);
    forgetDeleted(state, [a]);
    expect(state).toEqual({ [a]: { firstUnreferencedAt: t0, sightings: 1 } });
  });
});
