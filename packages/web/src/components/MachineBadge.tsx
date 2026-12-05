/** A small chip naming the machine a session was recorded on (shown only when several machines are synced). */

export interface MachineBadgeProps {
  machineId: string;
  machineName?: string;
}

/** The machine's name, or a short id when it is missing or just the id. */
export function machineLabel(machineId: string, machineName?: string): string {
  return machineName && machineName !== machineId ? machineName : machineId.slice(0, 8);
}

export function MachineBadge({ machineId, machineName }: MachineBadgeProps) {
  return (
    <span
      className="tv-chip tv-chip--machine"
      title={machineName ? `Machine: ${machineName} (${machineId})` : `Machine: ${machineId}`}
    >
      {machineLabel(machineId, machineName)}
    </span>
  );
}
