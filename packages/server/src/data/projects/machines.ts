import type { DuckDBConnection } from '@duckdb/node-api';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import type { MirrorScan } from '../indexing/mirror-scan.js';

type MachineRow = { id: string; name: string; is_local: boolean };

const fileMachines = new WeakMap<DuckDBConnection, Map<string, string>>();

// The machine of every indexed file by path, or undefined until the pass has read it from this database.
export function fileMachinesOf(conn: DuckDBConnection): Map<string, string> | undefined {
  return fileMachines.get(conn);
}

export function setFileMachines(conn: DuckDBConnection, machines: Map<string, string>): void {
  fileMachines.set(conn, machines);
}

const machinesSnapshot = new WeakMap<DuckDBConnection, MachineRow[]>();

export interface KnownMachine {
  name: string;
  isLocal: boolean;
}

let knownMachines: ReadonlyMap<string, KnownMachine> = new Map();

export function getKnownMachines(): ReadonlyMap<string, KnownMachine> {
  return knownMachines;
}

export function hasRemoteMachine(): boolean {
  for (const m of knownMachines.values()) if (!m.isLocal) return true;
  return false;
}

export function resetKnownMachinesForTests(): void {
  knownMachines = new Map();
}

async function machineRows(conn: DuckDBConnection): Promise<MachineRow[]> {
  let current = machinesSnapshot.get(conn);
  if (!current) {
    current = (await queryRows(conn, 'SELECT id, name, is_local FROM machines')).map((r) => ({
      id: String(r.id),
      name: String(r.name ?? ''),
      is_local: Boolean(r.is_local),
    }));
    machinesSnapshot.set(conn, current);
  }
  return current;
}

export async function seedKnownMachines(): Promise<void> {
  const rows = await machineRows(await getConnection());
  knownMachines = new Map(rows.map((r) => [r.id, { name: r.name, isLocal: r.is_local }]));
}

export async function refreshMachines(
  conn: DuckDBConnection,
  local: { id: string; name: string },
  scan: MirrorScan,
): Promise<boolean> {
  const current = await machineRows(conn);
  const desired = new Map<string, KnownMachine>();
  for (const r of current) {
    if (r.id !== local.id && (scan.unreadable || scan.failedMachines.has(r.id))) {
      desired.set(r.id, { name: r.name || r.id, isLocal: false });
    }
  }
  desired.set(local.id, { name: local.name, isLocal: true });
  for (const m of scan.machines) desired.set(m.id, { name: m.name, isLocal: false });

  const unchanged =
    current.length === desired.size &&
    current.every((r) => {
      const d = desired.get(r.id);
      return d !== undefined && d.name === r.name && d.isLocal === r.is_local;
    });
  if (unchanged) {
    knownMachines = desired;
    return false;
  }

  await conn.run('DELETE FROM machines');
  const values = [...desired].map(
    ([id, d]) => `(${sqlString(id)}, ${sqlString(d.name)}, ${d.isLocal ? 'TRUE' : 'FALSE'})`,
  );
  await conn.run(`INSERT INTO machines (id, name, is_local) VALUES ${values.join(', ')}`);
  machinesSnapshot.set(
    conn,
    [...desired].map(([id, d]) => ({ id, name: d.name, is_local: d.isLocal })),
  );
  knownMachines = desired;
  return true;
}
