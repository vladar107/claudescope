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

// The handlers must use the database: without a reference, garbage collection closes it and releases the lock.
const release = () => {
  connection.closeSync();
  instance.closeSync();
  process.exit(0);
};
process.stdin.resume();
process.stdin.on('end', release);
process.stdin.on('close', release);
