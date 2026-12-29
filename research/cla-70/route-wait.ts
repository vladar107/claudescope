// One-off research script (CLA-70): how long requests wait while the index refreshes.
// Usage: tsx route-wait.ts <tree> <corpus> <growFile> [steps] [linesPerStep]
import { fork } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { join } from 'node:path';

const [tree, corpus, growFile, stepsArg, linesArg] = process.argv.slice(2);
process.env.CLAUDE_PROJECTS_DIR = join(corpus, 'projects');
for (const name of ['CODEX_SESSIONS_DIR', 'JUNIE_SESSIONS_DIR', 'PI_SESSIONS_DIR', 'OPENCODE_DATA_DIR', 'OPENCODE_CONFIG_DIR', 'COPILOT_SESSIONS_DIR', 'GROK_SESSIONS_DIR', 'FREEHAND_SESSIONS_DIR', 'ANTIGRAVITY_CLI_DIR', 'ANTIGRAVITY_DIR']) {
  process.env[name] = join(corpus, 'no-agent', name.toLowerCase());
}
process.env.CLAUDESCOPE_HOME = join(corpus, 'home');
process.env.DUCKDB_PATH = join(corpus, 'home', 'index.duckdb');
process.env.REINDEX_INTERVAL_MS = '0';

async function main(): Promise<void> {
  const { default: Fastify } = await import(`${tree}/node_modules/fastify/fastify.js`);
  const { registerRoutes } = await import(`${tree}/packages/server/src/routes/index.js`);
  const { reindex } = await import(`${tree}/packages/server/src/data/indexing/index.js`);
  const { closeConnection } = await import(`${tree}/packages/server/src/db/duckdb.js`);
  const { runGrowingRefresh } = await import(`${tree}/packages/server/perf/refresh.js`);

  const app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as { port: number }).port;

  const probe = fork(new URL('./probe.mjs', import.meta.url).pathname, [String(port)]);
  const report = (): Promise<unknown> => new Promise((resolve) => { probe.once('message', resolve); probe.send('stop'); });
  await new Promise((r) => setTimeout(r, 3000));
  const idle = await report();
  console.log('idle server      ', JSON.stringify(idle));

  const probe2 = fork(new URL('./probe.mjs', import.meta.url).pathname, [String(port)]);
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  const result = await runGrowingRefresh({ file: growFile, steps: Number(stepsArg ?? 6), linesPerStep: Number(linesArg ?? 20) });
  loop.disable();
  const busy = await new Promise((resolve) => { probe2.once('message', resolve); probe2.send('stop'); });
  const walls = result.steps.map((s: { wallMs: number }) => s.wallMs).sort((a: number, b: number) => a - b);
  console.log('during refreshes ', JSON.stringify(busy));
  console.log(`refresh step median ${walls[Math.floor(walls.length / 2)].toFixed(0)} ms; event loop delay p50 ${(loop.percentile(50) / 1e6).toFixed(0)} ms p99 ${(loop.percentile(99) / 1e6).toFixed(0)} ms max ${(loop.max / 1e6).toFixed(0)} ms`);
  await app.close();
  await closeConnection();
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
