import type { MachineInfo } from '@claudescope/shared';

export interface MachineBadgeProps {
  machineId: string;
  machineName?: string;
  machines?: MachineInfo[];
}

const MACHINE_COLORS = 4;

export function machineLabel(machineId: string, machineName?: string): string {
  return machineName && machineName !== machineId ? machineName : machineId.slice(0, 8);
}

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
