import { DuckDBInstance } from '@duckdb/node-api';

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('usage: duckdb-lock-holder.mjs <dbPath>');
  process.exit(2);
}

const instance = await DuckDBInstance.create(dbPath);
const connection = await instance.connect();
await connection.run('SELECT 1');
process.stdout.write('locked\n');

process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
