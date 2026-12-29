import { DuckDBInstance } from '@duckdb/node-api';
import { mkdirSync } from 'node:fs';
import type { TestProject } from 'vitest/node';

// On Windows, test files that install the same extension at the same time fail on its file lock.
export default async function installDuckDbExtensions(project: TestProject): Promise<void> {
  const dir = project.config.env.DUCKDB_EXTENSION_DIR!;
  mkdirSync(dir, { recursive: true });
  const instance = await DuckDBInstance.create(':memory:');
  const conn = await instance.connect();
  try {
    await conn.run(`SET extension_directory = '${dir.replace(/'/g, "''")}'`);
    await conn.run('INSTALL json; INSTALL fts;');
  } finally {
    conn.disconnectSync();
    instance.closeSync();
  }
}
