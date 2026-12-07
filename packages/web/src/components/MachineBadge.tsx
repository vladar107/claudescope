/** A small chip naming the machine a session was recorded on (shown only when several machines are synced). */

import type { MachineInfo } from '@claudescope/shared';

export interface MachineBadgeProps {
  machineId: string;
  machineName?: string;
  /** The known machines, in `GET /api/machines` order; picks the chip's color. */
  machines?: MachineInfo[];
}

/** Number of `tv-machine--N` color classes in `browse.css`. */
const MACHINE_COLORS = 4;

/** The machine's name, or a short id when it is missing or just the id. */
export function machineLabel(machineId: string, machineName?: string): string {
  return machineName && machineName !== machineId ? machineName : machineId.slice(0, 8);
}

/**
 * Color slot for a machine: its position in the machine list (local first), so
 * the first {@link MACHINE_COLORS} machines never share a color; a machine the
 * list does not hold yet falls back to a hash of its id. No slot until the list
 * has loaded, so a chip never paints one color and then switches.
 */
function machineColor(machineId: string, machines: MachineInfo[]): number | null {
  if (machines.length === 0) return null;
  const index = machines.findIndex((m) => m.id === machineId);
  if (index >= 0) return index % MACHINE_COLORS;
  let hash = 0;
  for (const ch of machineId) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return hash % MACHINE_COLORS;
}

export function MachineBadge({ machineId, machineName, machines = [] }: MachineBadgeProps) {
  const color = machineColor(machineId, machines);
  return (
    <span
      className={color === null ? 'tv-chip tv-chip--machine' : `tv-chip tv-chip--machine tv-machine--${color}`}
      title={machineName ? `Machine: ${machineName} (${machineId})` : `Machine: ${machineId}`}
    >
      {machineLabel(machineId, machineName)}
    </span>
  );
}
