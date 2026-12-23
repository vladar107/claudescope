import { lstatSync, readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { MIRROR_DIR } from '../../config.js';
import type { AgentConnector, DiscoveredFile, SourceRoot } from '../../connectors/types.js';
import { isMachineId, readMirrorMachine, type MirrorMachine } from '../../machine.js';

export type MachineFile = DiscoveredFile & { machineId: string };

export function discoveryKey(connectorId: string, machineId: string): string {
  return `${connectorId}\u0000${machineId}`;
}

export interface MirrorScan {
  machines: MirrorMachine[];
  failedMachines: Set<string>;
  unreadable: boolean;
}

const warnedMirror = new Set<string>();
function warnMirrorOnce(key: string, message: string): void {
  if (warnedMirror.has(key)) return;
  warnedMirror.add(key);
  console.warn(`claudescope: ${message}`);
}

// A temporarily unreadable mirror must keep its indexed sessions.
export function scanMirror(localId: string): MirrorScan {
  const scan: MirrorScan = { machines: [], failedMachines: new Set(), unreadable: false };
  let entries: Dirent[];
  try {
    entries = readdirSync(MIRROR_DIR, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      scan.unreadable = true;
      warnMirrorOnce('unreadable', `cannot list ${MIRROR_DIR}; preserving every mirror machine's sessions: ${String(err)}`);
    }
    return scan;
  }
  warnedMirror.delete('unreadable');
  for (const entry of entries) {
    if (!entry.isDirectory() || !isMachineId(entry.name) || entry.name === localId) continue;
    const machine = readMirrorMachine(join(MIRROR_DIR, entry.name), entry.name);
    if (machine) {
      warnedMirror.delete(entry.name);
      scan.machines.push(machine);
    } else {
      scan.failedMachines.add(entry.name);
      warnMirrorOnce(
        entry.name,
        `mirror machine ${entry.name} has no valid machine.json; preserving its indexed sessions`,
      );
    }
  }
  return scan;
}

export function mirrorRoots(connector: AgentConnector, machineId: string): SourceRoot[] {
  return connector.roots().flatMap((root) => {
    const path = join(MIRROR_DIR, machineId, connector.id, root.name);
    try {
      if (!lstatSync(path).isDirectory()) return [];
      readdirSync(path);
      return [{ name: root.name, path }];
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];
      throw err;
    }
  });
}
