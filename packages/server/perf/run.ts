import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { generateCorpus } from './fixtures.js';
import type { BenchResult, Metric } from './types.js';

// With --corpus the two scenarios that the synthetic corpus cannot show at full size run on real
// transcripts: <corpus>/projects holds Claude Code transcripts and <corpus>/home is the state
// directory (its index is kept between runs, and a mirror/ in it is indexed too). The run cuts and
// appends transcripts, so the corpus must be a disposable copy, never an agent's own directory:
//   cp -cR ~/.claude/projects <corpus>/projects
const { values } = parseArgs({
  options: {
    out: { type: 'string', default: 'perf-result.json' },
    scale: { type: 'string', default: '1' },
    runs: { type: 'string', default: '5' },
    corpus: { type: 'string' },
    'grow-file': { type: 'string' },
    steps: { type: 'string', default: '8' },
    'lines-per-step': { type: 'string', default: '20' },
    session: { type: 'string' },
    parallel: { type: 'string', default: '4' },
    'heap-mb': { type: 'string' },
    'load-query': { type: 'string' },
    // Runs with the setting that keeps deleted sessions, to compare with a run without it.
    keep: { type: 'boolean', default: false },
  },
});

const scale = Math.max(1, Number(values.scale));
const runs = Math.max(1, Number(values.runs));
const outPath = resolve(String(values.out));
const corpus = values.corpus ? resolve(values.corpus) : undefined;

const AGENT_DIR_VARS = [
  'CODEX_SESSIONS_DIR',
  'JUNIE_SESSIONS_DIR',
  'PI_SESSIONS_DIR',
  'OPENCODE_DATA_DIR',
  'OPENCODE_CONFIG_DIR',
  'COPILOT_SESSIONS_DIR',
  'GROK_SESSIONS_DIR',
  'FREEHAND_SESSIONS_DIR',
  'ANTIGRAVITY_CLI_DIR',
  'ANTIGRAVITY_DIR',
  'ZED_DATA_DIR',
];

const realPath = (path: string): string => (existsSync(path) ? realpathSync(path) : path);
const within = (path: string, dir: string): boolean => path === dir || path.startsWith(dir + sep);

// A link is followed before the comparison: `cp -cR` of a linked directory copies the link.
function assertDisposable(dir: string): void {
  const owned = ['.claude', '.codex', '.junie', '.pi', '.copilot', '.gemini', '.grok', '.freehand', '.agents', '.claudescope', '.config/opencode', '.local/share/opencode']
    .map((name) => join(homedir(), name))
    .concat(['CLAUDESCOPE_HOME', 'CLAUDE_PROJECTS_DIR', ...AGENT_DIR_VARS].flatMap((name) => process.env[name] ?? []))
    .map(realPath);
  for (const path of [dir, join(dir, 'projects'), join(dir, 'home')].map(realPath)) {
    const hit = owned.find((o) => within(path, o) || within(o, path));
    if (hit) throw new Error(`--corpus must be a disposable copy: ${path} is, or holds, ${hit}`);
  }
}

function positiveInt(name: string, raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got "${raw}"`);
  return n;
}

if (corpus) assertDisposable(corpus);
const work = corpus ?? mkdtempSync(join(tmpdir(), 'claudescope-perf-'));
const projectsDir = join(work, 'projects');
process.env.CLAUDE_PROJECTS_DIR = projectsDir;
for (const name of AGENT_DIR_VARS) process.env[name] = join(work, 'no-agent', name.toLowerCase());
delete process.env.OPENCODE_DB_PATH;
process.env.CLAUDESCOPE_HOME = join(work, 'home');
process.env.DUCKDB_PATH = corpus ? join(work, 'home', 'index.duckdb') : join(work, 'index.duckdb');
process.env.REINDEX_INTERVAL_MS = '0';
process.env.CLAUDESCOPE_KEEP_DELETED_SESSIONS = values.keep ? '1' : '0';
mkdirSync(projectsDir, { recursive: true });
mkdirSync(process.env.CLAUDESCOPE_HOME, { recursive: true });

function table(metrics: Metric[]): string {
  const rows = metrics.map((m) => ({
    name: m.id + (m.headline ? ' *' : ''),
    value: m.value >= 100 ? m.value.toFixed(0) : m.value.toFixed(2),
    unit: m.unit,
  }));
  const w = Math.max(...rows.map((r) => r.name.length), 8);
  const vw = Math.max(...rows.map((r) => r.value.length), 5);
  const lines = rows.map((r) => `  ${r.name.padEnd(w)}  ${r.value.padStart(vw)}  ${r.unit}`);
  return lines.join('\n');
}

async function mainCorpus(): Promise<void> {
  const growFile = values['grow-file'] ? resolve(values['grow-file']) : undefined;
  if (growFile && !within(realPath(growFile), realPath(work))) throw new Error(`--grow-file must be a file of the corpus: ${growFile}`);
  const { runCorpusScenarios } = await import('./corpus.js');
  const result = await runCorpusScenarios({
    growFile,
    steps: positiveInt('steps', String(values.steps)),
    linesPerStep: positiveInt('lines-per-step', String(values['lines-per-step'])),
    sessionId: values.session,
    parallel: positiveInt('parallel', String(values.parallel)),
    heapMb: values['heap-mb'] ? positiveInt('heap-mb', values['heap-mb']) : undefined,
    loadQuery: values['load-query'],
  });
  writeFileSync(outPath, JSON.stringify({ node: process.version, timestamp: new Date().toISOString(), ...result }, null, 2) + '\n');
  console.log(`\n› wrote ${outPath}`);
}

async function main(): Promise<void> {
  const info = generateCorpus(projectsDir, {
    projects: 4,
    sessionsPerProject: 12 * scale,
    eventsPerSession: 60 * scale,
    largeSessions: 2,
    largeSessionEvents: 3000 * scale,
    toolRatio: 0.4,
    thinkingRatio: 0.5,
    seed: 1234,
  });

  const { runAllScenarios } = await import('./scenarios.js');
  const { closeConnection } = await import('../src/db/duckdb.js');

  console.log(
    `› corpus: ${info.totalEvents} events, ${(info.totalBytes / 1e6).toFixed(1)} MB (scale ${scale}, runs ${runs})`,
  );
  const metrics = await runAllScenarios(info, { runs, projectsDir });
  await closeConnection();

  const result: BenchResult = {
    meta: {
      schemaVersion: 2,
      timestamp: new Date().toISOString(),
      node: process.version,
      scale,
      runs,
      totalEvents: info.totalEvents,
      totalBytes: info.totalBytes,
    },
    metrics,
  };
  writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n');

  console.log(`\nResults (* = headline / CI-gated):\n${table(metrics)}`);
  console.log(`\n› wrote ${outPath}`);
}

const cleanUp = (): void => {
  if (!corpus) rmSync(work, { recursive: true, force: true });
};

(corpus ? mainCorpus() : main())
  .then(() => {
    cleanUp();
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    cleanUp();
    process.exit(1);
  });
