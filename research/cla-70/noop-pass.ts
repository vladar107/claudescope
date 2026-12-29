// One-off research script (CLA-70): cost of a refresh pass that finds nothing changed.
// Usage: tsx noop-pass.ts <tree> <corpus> [passes]
import { join } from 'node:path';

const [tree, corpus, passesArg] = process.argv.slice(2);
process.env.CLAUDE_PROJECTS_DIR = join(corpus, 'projects');
for (const name of ['CODEX_SESSIONS_DIR', 'JUNIE_SESSIONS_DIR', 'PI_SESSIONS_DIR', 'OPENCODE_DATA_DIR', 'OPENCODE_CONFIG_DIR', 'COPILOT_SESSIONS_DIR', 'GROK_SESSIONS_DIR', 'FREEHAND_SESSIONS_DIR', 'ANTIGRAVITY_CLI_DIR', 'ANTIGRAVITY_DIR']) {
  process.env[name] = join(corpus, 'no-agent', name.toLowerCase());
}
process.env.CLAUDESCOPE_HOME = join(corpus, 'home');
process.env.DUCKDB_PATH = join(corpus, 'home', 'index.duckdb');

async function main(): Promise<void> {
  const { reindex } = await import(`${tree}/packages/server/src/data/indexing/index.js`);
  const { closeConnection } = await import(`${tree}/packages/server/src/db/duckdb.js`);
  await reindex();
  await reindex();
  const walls: number[] = [];
  const cpus: number[] = [];
  const mains: number[] = [];
  for (let i = 0; i < Number(passesArg ?? 10); i += 1) {
    const cpu = process.cpuUsage();
    const main = process.threadCpuUsage();
    const t = performance.now();
    await reindex();
    walls.push(performance.now() - t);
    const used = process.cpuUsage(cpu);
    const mainUsed = process.threadCpuUsage(main);
    cpus.push((used.user + used.system) / 1000);
    mains.push((mainUsed.user + mainUsed.system) / 1000);
  }
  const median = (v: number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] as number;
  console.log(`no-change pass, median of ${walls.length}: wall ${median(walls).toFixed(0)} ms, CPU ${median(cpus).toFixed(0)} ms, main thread ${median(mains).toFixed(0)} ms`);
  await closeConnection();
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
