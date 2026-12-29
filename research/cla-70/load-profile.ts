// One-off research script (CLA-70): where the time of one session load goes, in process.
// Usage: tsx load-profile.ts <corpus> <sessionId> [repeat]
import { createReadStream } from 'node:fs';
import { join } from 'node:path';

const [corpus, sessionId, repeatArg] = process.argv.slice(2);
const WT = `${process.cwd()}/packages/server/src`;
process.env.CLAUDE_PROJECTS_DIR = join(corpus, 'projects');
for (const name of ['CODEX_SESSIONS_DIR', 'JUNIE_SESSIONS_DIR', 'PI_SESSIONS_DIR', 'OPENCODE_DATA_DIR', 'OPENCODE_CONFIG_DIR', 'COPILOT_SESSIONS_DIR', 'GROK_SESSIONS_DIR', 'FREEHAND_SESSIONS_DIR', 'ANTIGRAVITY_CLI_DIR', 'ANTIGRAVITY_DIR']) {
  process.env[name] = join(corpus, 'no-agent', name.toLowerCase());
}
process.env.CLAUDESCOPE_HOME = join(corpus, 'home');
process.env.DUCKDB_PATH = join(corpus, 'home', 'index.duckdb');
process.env.REINDEX_INTERVAL_MS = '0';

const threadCpu = (): number => {
  const u = (process as unknown as { threadCpuUsage: () => NodeJS.CpuUsage }).threadCpuUsage();
  return (u.user + u.system) / 1000;
};
const procCpu = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};
const mb = (n: number): string => (n / 1048576).toFixed(0);

async function phase<T>(name: string, fn: () => Promise<T> | T, rows: string[][]): Promise<T> {
  const w = process.hrtime.bigint();
  const t = threadCpu();
  const p = procCpu();
  const out = await fn();
  const wall = Number(process.hrtime.bigint() - w) / 1e6;
  const m = process.memoryUsage();
  rows.push([name, wall.toFixed(0), (threadCpu() - t).toFixed(0), (procCpu() - p).toFixed(0), mb(m.heapUsed), mb(m.rss)]);
  return out;
}

const NEWLINE = 0x0a;
type Stage = 'read' | 'split' | 'string' | 'parse';
async function staged(paths: string[], stage: Stage): Promise<number> {
  let n = 0;
  for (const path of paths) {
    let pending: Buffer[] = [];
    const push = (parts: Buffer[]): void => {
      const buf = Buffer.concat(parts);
      if (stage === 'split') {
        n += buf.length;
        return;
      }
      const line = buf.toString('utf8').trim();
      if (stage === 'string') {
        n += line.length;
        return;
      }
      if (!line) return;
      try {
        const event = JSON.parse(line) as { type?: string };
        n += event.type ? 1 : 0;
      } catch {}
    };
    for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) {
      if (stage === 'read') {
        n += chunk.length;
        continue;
      }
      let start = 0;
      for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
        push([...pending, chunk.subarray(start, end)]);
        pending = [];
        start = end + 1;
      }
      pending.push(chunk.subarray(start));
    }
    push(pending);
  }
  return n;
}

async function main(): Promise<void> {
  const { getConnection, queryRows, sqlString, closeConnection } = await import(`${WT}/db/duckdb.js`);
  const { connectorById } = await import(`${WT}/connectors/registry.js`);
  const { assembleThread, buildSubagentRuns } = await import(`${WT}/data/sessions/parser.js`);
  const { linkImages } = await import(`${WT}/data/sessions/images.js`);
  const { sessionRow } = await import(`${WT}/data/sessions/list.js`);
  const { rowToSessionMeta } = await import(`${WT}/data/sessions/meta.js`);

  const conn = await getConnection();
  const files = await queryRows(conn, `SELECT path, connector_id, size_bytes FROM files WHERE session_id = ${sqlString(sessionId)} ORDER BY path`);
  const paths: string[] = files.map((r: Record<string, unknown>) => String(r.path));
  const bytes = files.reduce((s: number, r: Record<string, unknown>) => s + Number(r.size_bytes), 0);
  const connector = connectorById(String(files[0]?.connector_id ?? ''));
  const meta = rowToSessionMeta(await sessionRow(sessionId));
  console.log(`session ${sessionId}: ${paths.length} files, ${(bytes / 1e6).toFixed(0)} MB, connector ${connector.id}`);

  const repeat = Number(repeatArg ?? 1);
  for (let i = 0; i < repeat; i++) {
    const rows: string[][] = [['phase', 'wall ms', 'main CPU ms', 'process CPU ms', 'heap MB', 'RSS MB']];
    await phase('files query (DuckDB)', () => queryRows(conn, `SELECT path, connector_id FROM files WHERE session_id = ${sqlString(sessionId)} ORDER BY path`), rows);
    const data = await phase('loadSession (read + parse + drop)', () => connector.loadSession(sessionId, paths, { imageChars: 0 }), rows);
    const thread = await phase('assembleThread', () => assembleThread(data.mainEvents, { deriveContextSizes: true }), rows);
    const runs = await phase('buildSubagentRuns', () => buildSubagentRuns(thread, data.subagents, { deriveContextSizes: true }), rows);
    const linked = await phase('linkImages', () => {
      const urlOf = (): string => '/api/sessions/x/images/y/0';
      return {
        thread: linkImages(thread, undefined, urlOf),
        subagents: runs.map((r: { thread: unknown[]; agentId: string }) => ({ ...r, thread: linkImages(r.thread, r.agentId, urlOf) })),
      };
    }, rows);
    const json = await phase('JSON.stringify', () => JSON.stringify({ meta, thread: linked.thread, subagents: linked.subagents }), rows);
    console.log(`\nrun ${i + 1}: events main ${data.mainEvents.length}, subagents ${data.subagents.length} with ${data.subagents.reduce((s: number, r: { events: unknown[] }) => s + r.events.length, 0)} events, response ${(json.length / 1e6).toFixed(1)} MB`);
    for (const r of rows) console.log('  ' + r[0].padEnd(36) + r.slice(1).map((c) => c.padStart(15)).join(''));
  }

  if (process.env.STAGES === '1') {
    const rows: string[][] = [['stage', 'wall ms', 'main CPU ms', 'process CPU ms', 'heap MB', 'RSS MB']];
    await phase('plain read of the files', () => staged(paths, 'read'), rows);
    await phase('+ split into lines', () => staged(paths, 'split'), rows);
    await phase('+ decode to a string', () => staged(paths, 'string'), rows);
    await phase('+ JSON.parse', () => staged(paths, 'parse'), rows);
    console.log('\nstages of reading (each includes the ones above):');
    for (const r of rows) console.log('  ' + r[0].padEnd(36) + r.slice(1).map((c) => c.padStart(15)).join(''));
  }
  await closeConnection();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
