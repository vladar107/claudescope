// One-off research script (CLA-70): order-independent hashes of the index tables, to compare the
// index a prototype leaves with the one the unchanged code leaves. Prints hashes only, no content.
// Usage: tsx index-hash.ts <tree> <index.duckdb>
const [tree, dbPath] = process.argv.slice(2);
async function main(): Promise<void> {
  const { DuckDBInstance } = await import(`${tree}/node_modules/@duckdb/node-api/lib/index.js`);
  const db = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
  const conn = await db.connect();
  const tables = ['events', 'sessions', 'file_edits', 'titles', 'pr_links', 'compactions', 'shadowed_sessions', 'files'];
  for (const table of tables) {
    const cols = (await (await conn.run(`SELECT column_name FROM information_schema.columns WHERE table_name = '${table}' ORDER BY ordinal_position`)).getRows()).map((r: unknown[]) => String(r[0]));
    const skip = table === 'files' ? ['mtime_ms', 'indexed_at'] : [];
    const parts: string[] = [];
    for (const col of cols) {
      if (skip.includes(col)) continue;
      const row = (await (await conn.run(`SELECT count(*), bit_xor(hash("${col}"::VARCHAR)) FROM ${table}`)).getRows())[0] as unknown[];
      parts.push(`${col}=${String(row[1]).slice(-6)}`);
      if (parts.length === 1) parts.unshift(`rows=${row[0]}`);
    }
    const all = (await (await conn.run(`SELECT bit_xor(hash(t::VARCHAR)) FROM (SELECT ${cols.filter((c: string) => !skip.includes(c)).map((c: string) => `"${c}"`).join(', ')} FROM ${table}) t`)).getRows())[0] as unknown[];
    console.log(`${table} all=${all[0]} ${parts.join(' ')}`);
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
