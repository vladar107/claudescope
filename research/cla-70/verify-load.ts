// One-off research script (CLA-70): a hash of what loadSession returns, to compare two builds or flags.
// Usage: tsx verify-load.ts <tree> <sessionDirPrefix> (the path of the main transcript without .jsonl)
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

const [tree, prefix] = process.argv.slice(2);
async function main(): Promise<void> {
  const { claudeCodeConnector } = await import(`${tree}/packages/server/src/connectors/claude-code/claude-code.js`);
  const sessionId = basename(prefix);
  const subDir = join(prefix, 'subagents');
  const paths = [`${prefix}.jsonl`, ...(existsSync(subDir) ? readdirSync(subDir).filter((f) => f.endsWith('.jsonl')).map((f) => join(subDir, f)) : [])];
  const start = Date.now();
  const data = await claudeCodeConnector.loadSession(sessionId, paths, { imageChars: 0 });
  const hash = (events: unknown[]): string => {
    const h = createHash('sha256');
    for (const e of events) h.update(JSON.stringify(e)).update('\n');
    return h.digest('hex').slice(0, 16);
  };
  console.log(`main ${data.mainEvents.length} events ${hash(data.mainEvents)}`);
  for (const s of data.subagents) console.log(`sub ${s.agentId} ${s.events.length} events ${hash(s.events)}`);
  console.log(`# ${Date.now() - start} ms, heap ${(process.memoryUsage().heapUsed / 1048576).toFixed(0)} MB, rss ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`);
}
main().catch((err) => { console.error(err); process.exit(1); });
