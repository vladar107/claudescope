import Fastify from 'fastify';
import { reindex } from '../src/data/indexing/index.js';
import { closeConnection } from '../src/db/duckdb.js';
import { registerRoutes } from '../src/routes/index.js';

export interface ServerSample {
  type: 'sample';
  atMs: number;
  rss: number;
  heapUsed: number;
  external: number;
  cpuMs: number;
}

const SAMPLE_MS = 100;

// Runs the real routes in a process of its own, so that a crash ends this process and not the run.
async function main(): Promise<void> {
  const app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  setInterval(() => {
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const sample: ServerSample = {
      type: 'sample',
      atMs: Date.now(),
      rss: memory.rss,
      heapUsed: memory.heapUsed,
      external: memory.external,
      cpuMs: (cpu.user + cpu.system) / 1000,
    };
    process.send?.(sample);
  }, SAMPLE_MS);

  process.on('message', (message) => {
    if ((message as { type?: string }).type !== 'stop') return;
    void app
      .close()
      .then(closeConnection)
      .finally(() => process.exit(0));
  });
  process.send?.({ type: 'ready', port });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
