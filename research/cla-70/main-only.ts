// One-off research script (CLA-70): time of loading a session with and without its subagent files.
// Usage: tsx main-only.ts <tree> <main transcript without .jsonl>
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';

const [tree, prefix] = process.argv.slice(2);
async function main(): Promise<void> {
  const { claudeCodeConnector } = await import(`${tree}/packages/server/src/connectors/claude-code/claude-code.js`);
  const sessionId = basename(prefix);
  const subDir = join(prefix, 'subagents');
  const subs = existsSync(subDir) ? readdirSync(subDir).filter((f) => f.endsWith('.jsonl')).map((f) => join(subDir, f)) : [];
  const mb = (paths: string[]): string => (paths.reduce((n, p) => n + statSync(p).size, 0) / 1e6).toFixed(0);
  for (const [label, paths] of [['main only', [`${prefix}.jsonl`]], ['all files', [`${prefix}.jsonl`, ...subs]], ['main only', [`${prefix}.jsonl`]]] as const) {
    global.gc?.();
    const t = performance.now();
    const data = await claudeCodeConnector.loadSession(sessionId, [...paths], { imageChars: 0 });
    const ms = performance.now() - t;
    const events = data.mainEvents.length + data.subagents.reduce((n: number, s: { events: unknown[] }) => n + s.events.length, 0);
    console.log(`${label}: ${paths.length} files, ${mb([...paths])} MB, ${events} events, ${ms.toFixed(0)} ms, heap ${(process.memoryUsage().heapUsed / 1e6).toFixed(0)} MB`);
  }
}
main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
