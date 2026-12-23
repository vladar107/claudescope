import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ProjectRef } from '@claudescope/shared';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { readRow } from '../../db/row.js';
import { localMachine } from '../../machine.js';
import { displayNameFromCwd, projectIdFromCwd } from './id.js';

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// Remote sessions are excluded: their project files are not on this disk.
export async function localProjects(): Promise<ProjectRef[]> {
  const conn = await getConnection();
  const rows = await queryRows(
    conn,
    `SELECT DISTINCT project_cwd AS cwd FROM sessions
     WHERE machine_id = ${sqlString(localMachine().id)} AND project_cwd IS NOT NULL
     ORDER BY 1`,
  );
  return rows
    .map((r) => readRow(r, 'local-projects').str('cwd'))
    .filter((cwd) => isAbsolute(cwd) && isDir(cwd))
    .map((cwd) => ({ id: projectIdFromCwd(cwd), cwd, displayName: displayNameFromCwd(cwd) }));
}
