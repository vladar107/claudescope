// One-off research script (CLA-70): hash of the session route's answer with its keys sorted, to
// compare the answer of a prototype with the unchanged code's. Prints sizes and hashes only.
// Usage: tsx answer-hash.ts <tree> <corpus> <sessionId> [query]
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

const [tree, corpus, sessionId, query = 'images=url'] = process.argv.slice(2);
process.env.CLAUDE_PROJECTS_DIR = join(corpus, 'projects');
for (const name of ['CODEX_SESSIONS_DIR', 'JUNIE_SESSIONS_DIR', 'PI_SESSIONS_DIR', 'OPENCODE_DATA_DIR', 'OPENCODE_CONFIG_DIR', 'COPILOT_SESSIONS_DIR', 'GROK_SESSIONS_DIR', 'FREEHAND_SESSIONS_DIR', 'ANTIGRAVITY_CLI_DIR', 'ANTIGRAVITY_DIR']) {
  process.env[name] = join(corpus, 'no-agent', name.toLowerCase());
}
process.env.CLAUDESCOPE_HOME = join(corpus, 'home');
process.env.DUCKDB_PATH = join(corpus, 'home', 'index.duckdb');

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sorted((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

async function main(): Promise<void> {
  const child = fork(`${tree}/packages/server/perf/session-server.ts`, [], { execArgv: process.execArgv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const port = await new Promise<number>((resolve) => {
    child.on('message', (m) => { const msg = m as { type: string; port?: number }; if (msg.type === 'ready') resolve(msg.port as number); });
  });
  const url = `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(sessionId)}?${query}`;
  const answers = await Promise.all([fetch(url), fetch(url)].map(async (p) => { const r = await p; return { status: r.status, text: await r.text() }; }));
  for (const a of answers) {
    const hash = createHash('sha256');
    const body = sorted(JSON.parse(a.text)) as { thread: unknown[]; subagents: unknown[] } & Record<string, unknown>;
    const { thread, subagents, ...rest } = body;
    hash.update(JSON.stringify(rest));
    for (const item of thread) hash.update(JSON.stringify(item));
    for (const run of subagents) {
      const { thread: runThread, ...runRest } = run as { thread: unknown[] };
      hash.update(JSON.stringify(runRest));
      for (const item of runThread) hash.update(JSON.stringify(item));
    }
    console.log(`status ${a.status} bytes ${Buffer.byteLength(a.text)} sha256 ${hash.digest('hex').slice(0, 16)}`);
  }
  child.send({ type: 'stop' });
}

main().then(() => setTimeout(() => process.exit(0), 500), (err) => { console.error(err); process.exit(1); });
