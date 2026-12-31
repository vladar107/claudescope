import { lstatSync, readdirSync, statSync, type Dirent } from 'node:fs';
import { dirname, join } from 'node:path';
import { MIRROR_DIR, MIRRORS_DIR } from '../../config.js';
import { isAbsent } from '../../connectors/source-files.js';
import type { AgentConnector, DiscoveredFile, ReportUnreadable, SourceRoot } from '../../connectors/types.js';
import { isMachineId, readMirrorMachine, type MirrorMachine } from '../../machine.js';
import { mirrorDirs, mirrorPlace } from '../../mirror-dirs.js';

export type MachineFile = DiscoveredFile & { machineId: string };

/** `place` is the machine dir in a mirror, or the id of this machine. */
export function discoveryKey(connectorId: string, place: string): string {
  return `${connectorId}\u0000${place}`;
}

export interface MirrorCopy {
  machineId: string;
  dir: string;
}

export interface MirrorScan {
  /** One entry per machine, however many mirrors hold it. */
  machines: MirrorMachine[];
  copies: MirrorCopy[];
  failedMachines: Set<string>;
  unreadable: boolean;
  /** One machine may have files in more than one mirror. */
  overlap: boolean;
  /** The mirror that holds this path could not be read. */
  inDoubt(path: string): boolean;
}

const warnedMirror = new Set<string>();
function warnMirrorOnce(key: string, message: string): void {
  if (warnedMirror.has(key)) return;
  warnedMirror.add(key);
  console.warn(`claudescope: ${message}`);
}

function writtenAt(machineDir: string): number {
  try {
    return statSync(join(machineDir, 'machine.json')).mtimeMs;
  } catch {
    return 0;
  }
}

// A temporarily unreadable mirror must keep its indexed sessions.
export function scanMirror(localId: string): MirrorScan {
  const failedDirs = new Set<string>();
  const unreadableDirs = new Set<string>();
  const found = new Map<string, { machine: MirrorMachine; at: number }>();
  const scan: MirrorScan = {
    machines: [],
    copies: [],
    failedMachines: new Set(),
    unreadable: false,
    overlap: false,
    inDoubt(path) {
      if (unreadableDirs.size === 0 && failedDirs.size === 0) return false;
      const place = mirrorPlace(path);
      if (!place) return false;
      const mirrorDir = dirname(place.machineDir);
      return failedDirs.has(place.machineDir) || unreadableDirs.has(mirrorDir) || unreadableDirs.has(dirname(mirrorDir));
    },
  };
  const unreadable = (dir: string, err: unknown): void => {
    scan.unreadable = true;
    unreadableDirs.add(dir);
    warnMirrorOnce(dir, `cannot list ${dir}; preserving every mirror machine's sessions: ${String(err)}`);
  };

  let dirs = [MIRROR_DIR];
  try {
    dirs = mirrorDirs();
    warnedMirror.delete(MIRRORS_DIR);
  } catch (err) {
    unreadable(MIRRORS_DIR, err);
  }
  for (const mirrorDir of dirs) {
    let entries: Dirent[];
    try {
      entries = readdirSync(mirrorDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable(mirrorDir, err);
      continue;
    }
    warnedMirror.delete(mirrorDir);
    for (const entry of entries) {
      if (!entry.isDirectory() || !isMachineId(entry.name) || entry.name === localId) continue;
      const dir = join(mirrorDir, entry.name);
      const machine = readMirrorMachine(dir, entry.name);
      if (!machine) {
        failedDirs.add(dir);
        scan.failedMachines.add(entry.name);
        warnMirrorOnce(dir, `mirror machine ${entry.name} has no valid machine.json; preserving its indexed sessions`);
        continue;
      }
      warnedMirror.delete(dir);
      scan.copies.push({ machineId: machine.id, dir });
      // The file is written only when the name or home changes, so the newest one is current.
      const at = writtenAt(dir);
      const known = found.get(machine.id);
      if (!known || at > known.at) found.set(machine.id, { machine, at });
    }
  }
  scan.machines = [...found.values()].map((f) => f.machine);
  scan.overlap = scan.unreadable || found.size < scan.copies.length || [...scan.failedMachines].some((id) => found.has(id));
  return scan;
}

export function mirrorRoots(
  connector: AgentConnector,
  machineDir: string,
  unreadable: ReportUnreadable,
): SourceRoot[] {
  return connector.roots().flatMap((root) => {
    const path = join(machineDir, connector.id, root.name);
    try {
      if (!lstatSync(path).isDirectory()) return [];
      readdirSync(path);
      return [{ name: root.name, path }];
    } catch (err) {
      if (!isAbsent(err)) unreadable(path);
      return [];
    }
  });
}

/** A discovered time can include that of a directory, which a mirror gets from the download. */
function transcriptTime(file: DiscoveredFile): number {
  try {
    return Math.floor(lstatSync(file.path).mtimeMs);
  } catch {
    return file.mtimeMs;
  }
}

/**
 * The mirror files to leave out, because another storage holds the same file of the same machine and
 * that copy is newer. Depends only on the files, so that the index equals a rebuild.
 */
export function repeatedCopies(files: Iterable<DiscoveredFile>): Set<string> {
  const best = new Map<string, DiscoveredFile>();
  const repeated = new Set<string>();
  for (const file of files) {
    const place = mirrorPlace(file.path);
    if (!place) continue;
    const key = `${place.machineId}/${place.relPath}`;
    const other = best.get(key);
    if (!other) {
      best.set(key, file);
      continue;
    }
    if (other.path === file.path) continue;
    const newer =
      transcriptTime(file) - transcriptTime(other) || file.mtimeMs - other.mtimeMs || file.size - other.size || (file.path < other.path ? 1 : -1);
    if (newer > 0) best.set(key, file);
    repeated.add(newer > 0 ? other.path : file.path);
  }
  return repeated;
}
