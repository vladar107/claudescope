import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isAbsent, statSource } from '../source-files.js';
import type { DiscoveredFile, ReportUnreadable, SourceRoot } from '../types.js';

interface Listing {
  dev: number;
  ino: number;
  ctimeMs: number;
  readAtMs: number;
  /** The transcripts and directories in it, in the order of the directory. */
  entries: { path: string; isDirectory: boolean }[];
}

// A change in the same clock tick as the reading would leave no trace in the directory's time.
const SETTLED_MS = 10_000;
// For file systems that do not keep the time of a directory.
const MAX_AGE_MS = 10 * 60_000;

const listingsByRoot = new Map<string, Map<string, Listing>>();

function listingOf(dir: string, known: Listing | undefined, unreadable?: ReportUnreadable): Listing | null {
  try {
    const now = Date.now();
    // Taken before the reading, so that a change during it is seen by the next walk.
    const { dev, ino, ctimeMs } = statSync(dir);
    if (
      known &&
      known.dev === dev &&
      known.ino === ino &&
      known.ctimeMs === ctimeMs &&
      ctimeMs < known.readAtMs - SETTLED_MS &&
      Math.abs(now - known.readAtMs) < MAX_AGE_MS
    ) {
      return known;
    }
    const entries: Listing['entries'] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const isDirectory = entry.isDirectory();
      if (isDirectory || (entry.isFile() && entry.name.endsWith('.jsonl'))) {
        entries.push({ path: join(dir, entry.name), isDirectory });
      }
    }
    return { dev, ino, ctimeMs, readAtMs: now, entries };
  } catch (err) {
    if (!isAbsent(err)) unreadable?.(dir);
    return null;
  }
}

/** Reads a directory again only when it changed: thousands of them would be most of an idle pass. */
export function discoverTranscripts(root: SourceRoot, unreadable?: ReportUnreadable): DiscoveredFile[] {
  const out: DiscoveredFile[] = [];
  const known = listingsByRoot.get(root.path);
  const listings = new Map<string, Listing>();

  const walk = (dir: string): void => {
    const listing = listingOf(dir, known?.get(dir), unreadable);
    if (!listing) return;
    listings.set(dir, listing);
    for (const { path, isDirectory } of listing.entries) {
      if (isDirectory) {
        walk(path);
        continue;
      }
      const st = statSource(path, unreadable);
      if (st) out.push({ path, ...st });
    }
  };

  walk(root.path);
  listingsByRoot.set(root.path, listings);
  return out;
}
