import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DiscoveredFile, SourceRoot } from '../types.js';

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

function listingOf(dir: string, known: Listing | undefined): Listing | null {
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
  } catch {
    return null;
  }
}

/** Reads a directory again only when it changed: thousands of them would be most of an idle pass. */
export function discoverTranscripts(root: SourceRoot): DiscoveredFile[] {
  const out: DiscoveredFile[] = [];
  const known = listingsByRoot.get(root.path);
  const listings = new Map<string, Listing>();

  const walk = (dir: string): void => {
    const listing = listingOf(dir, known?.get(dir));
    if (!listing) return;
    listings.set(dir, listing);
    for (const { path, isDirectory } of listing.entries) {
      if (isDirectory) {
        walk(path);
        continue;
      }
      try {
        const st = statSync(path);
        out.push({ path, mtimeMs: Math.floor(st.mtimeMs), size: st.size });
      } catch {}
    }
  };

  walk(root.path);
  listingsByRoot.set(root.path, listings);
  return out;
}
