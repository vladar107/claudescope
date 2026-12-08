/**
 * Fitness function: one sessions-dir walk per indexer pass.
 *
 * `discover()` walks the Codex sessions dir once at the start of a pass;
 * `getCodexContext()` (used to resolve a subagent's root thread while
 * preparing it) must reuse that same walk instead of re-`readdirSync`-ing for
 * every subagent rollout it prepares. See `listRollouts`/`getCodexContext` in
 * `connectors/codex/normalize.ts`.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanonicalRow } from '../src/connectors/canonical.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

const work = mkdtempSync(join(tmpdir(), 'claudescope-codex-walk-'));
const codexDir = join(work, 'codex');

// Isolate every other source dir so this suite touches nothing but its own
// fixtures, and set CLAUDESCOPE_HOME before any server module is imported.
process.env.CLAUDE_PROJECTS_DIR = join(work, 'claude-empty');
process.env.CODEX_SESSIONS_DIR = codexDir;
process.env.JUNIE_SESSIONS_DIR = join(work, 'junie-empty');
process.env.PI_SESSIONS_DIR = join(work, 'pi-empty');
process.env.OPENCODE_DATA_DIR = join(work, 'opencode-empty');
process.env.COPILOT_SESSIONS_DIR = join(work, 'copilot-empty');
process.env.ANTIGRAVITY_CLI_DIR = join(work, 'antigravity-empty');
process.env.ANTIGRAVITY_DIR = join(work, 'antigravity-empty-desktop');
process.env.GROK_SESSIONS_DIR = join(work, 'grok-empty');
process.env.FREEHAND_SESSIONS_DIR = join(work, 'freehand-empty');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const jsonl = (events: unknown[]): string => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
const ts = (s: number) => `2026-01-01T10:00:${String(s).padStart(2, '0')}.000Z`;

const rootId = 'codex-sess-root';
const childId = '019f2222-aaaa-7bbb-8ccc-000000000001';
const grandchildId = '019f2222-aaaa-7bbb-8ccc-000000000002';
const lateChildId = '019f2222-aaaa-7bbb-8ccc-000000000003';

const rolloutsDir = join(codexDir, '2026', '01', '01');

/** A root rollout: no `thread_source`, so it stays a top-level session. */
function writeRootRollout(): string {
  mkdirSync(rolloutsDir, { recursive: true });
  const file = join(rolloutsDir, `rollout-2026-01-01T10-00-00-${rootId}.jsonl`);
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(0), payload: { id: rootId, cwd: '/tmp/codexproj', git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(1), payload: { model: 'gpt-5.4', cwd: '/tmp/codexproj' } },
      { type: 'response_item', timestamp: ts(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'walk once please' }] } },
      { type: 'response_item', timestamp: ts(3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'on it' }] } },
    ]),
  );
  return file;
}

/** A depth-1 subagent rollout, parented directly under the root. */
function writeChildRollout(): string {
  mkdirSync(rolloutsDir, { recursive: true });
  const file = join(rolloutsDir, `rollout-2026-01-01T10-01-00-${childId}.jsonl`);
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(10), payload: { id: childId, cwd: '/tmp/codexproj', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: rootId, depth: 1, agent_nickname: 'Linnaeus', agent_role: 'explorer' } } }, git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(11), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(12), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'scan the repo' }] } },
      { type: 'response_item', timestamp: ts(13), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'scanning' }] } },
    ]),
  );
  return file;
}

/** A depth-2 subagent rollout: `parent_thread_id` names the depth-1 child. */
function writeGrandchildRollout(): string {
  mkdirSync(rolloutsDir, { recursive: true });
  const file = join(rolloutsDir, `rollout-2026-01-01T10-02-00-${grandchildId}.jsonl`);
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(20), payload: { id: grandchildId, cwd: '/tmp/codexproj', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: childId, depth: 2, agent_nickname: 'Chronicler', agent_role: 'summarizer' } } }, git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(21), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(22), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'summarize findings' }] } },
      { type: 'response_item', timestamp: ts(23), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'summary done' }] } },
    ]),
  );
  return file;
}

/** A depth-1 rollout written AFTER the initial walk, to probe staleness. */
function writeLateChildRollout(): string {
  mkdirSync(rolloutsDir, { recursive: true });
  const file = join(rolloutsDir, `rollout-2026-01-01T10-03-00-${lateChildId}.jsonl`);
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(30), payload: { id: lateChildId, cwd: '/tmp/codexproj', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: rootId, depth: 1, agent_nickname: 'Latecomer', agent_role: 'explorer' } } }, git: { branch: 'main' } } },
      { type: 'turn_context', timestamp: ts(31), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(32), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'joined late' }] } },
      { type: 'response_item', timestamp: ts(33), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'noted' }] } },
    ]),
  );
  return file;
}

let codexConnector: typeof import('../src/connectors/codex/codex.js')['codexConnector'];
let getCodexContext: typeof import('../src/connectors/codex/normalize.js')['getCodexContext'];
let ndjsonCache: typeof import('../src/connectors/ndjson-cache.js')['ndjsonCache'];
let childPath: string;
let grandchildPath: string;

beforeAll(async () => {
  writeRootRollout();
  childPath = writeChildRollout();
  grandchildPath = writeGrandchildRollout();
  ({ codexConnector } = await import('../src/connectors/codex/codex.js'));
  ({ getCodexContext } = await import('../src/connectors/codex/normalize.js'));
  ({ ndjsonCache } = await import('../src/connectors/ndjson-cache.js'));
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('codex walk reuse', () => {
  it('reuses discover()\'s walk instead of re-walking per subagent prepare', async () => {
    const discovered = codexConnector.discover(codexConnector.roots()[0]!);
    expect(discovered.length).toBe(3);

    vi.mocked(readdirSync).mockClear();
    await codexConnector.prepare(childPath);
    await codexConnector.prepare(grandchildPath);

    const underSessionsDir = vi
      .mocked(readdirSync)
      .mock.calls.filter((call) => String(call[0]).startsWith(codexDir));
    expect(underSessionsDir).toHaveLength(0);
  });

  it('still resolves a multi-level subagent to its root after reuse', () => {
    const cache = ndjsonCache('codex');
    const raw = readFileSync(cache.path(grandchildPath), 'utf8');
    const rows: CanonicalRow[] = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as CanonicalRow);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.session_id).toBe(rootId);
      expect(row.is_sidechain).toBe(true);
    }
  });

  it('resolves a rollout added after the last discover(), and picks it up on the next one', async () => {
    const latePath = writeLateChildRollout();

    // No discover() call in between: getCodexContext() must still be usable —
    // a direct child of an already-known root resolves without needing the
    // memo to include the new file at all.
    await codexConnector.prepare(latePath);
    const cache = ndjsonCache('codex');
    const raw = readFileSync(cache.path(latePath), 'utf8');
    const rows: CanonicalRow[] = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as CanonicalRow);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.session_id).toBe(rootId);

    // The next discover() re-walks and refreshes the memo with the new file.
    codexConnector.discover(codexConnector.roots()[0]!);
    expect(getCodexContext(latePath).parents.get(lateChildId)).toBe(rootId);
  });
});

/** A rollout under `<root>/2026/01/02/`, a subagent of `parentId` when given. */
function writeRolloutIn(root: string, id: string, parentId?: string): string {
  const dir = join(root, '2026', '01', '02');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-01-02T10-00-00-${id}.jsonl`);
  const meta = parentId
    ? { id, cwd: '/tmp/codexproj', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'explorer' } } } }
    : { id, cwd: '/tmp/codexproj' };
  writeFileSync(
    file,
    jsonl([
      { type: 'session_meta', timestamp: ts(40), payload: meta },
      { type: 'turn_context', timestamp: ts(41), payload: { model: 'gpt-5.4' } },
      { type: 'response_item', timestamp: ts(42), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `hello ${id}` }] } },
    ]),
  );
  return file;
}

function sessionIdsOf(path: string): string[] {
  const raw = readFileSync(ndjsonCache('codex').path(path), 'utf8');
  return [...new Set(raw.trim().split('\n').map((line) => (JSON.parse(line) as CanonicalRow).session_id))];
}

describe('codex context per root', () => {
  // A depth-2 subagent resolves its root thread through the parent map, so it
  // only lands on the right session when the map comes from its OWN root.
  const mirrorRoot = join(work, 'mirror', 'codex', 'sessions');
  const mirrorIds = ['codex-mirror-root', '019f3333-aaaa-7bbb-8ccc-000000000001', '019f3333-aaaa-7bbb-8ccc-000000000002'];

  it('links each root\'s subagents within that root and walks each root once', async () => {
    writeRolloutIn(mirrorRoot, mirrorIds[0]!);
    writeRolloutIn(mirrorRoot, mirrorIds[1]!, mirrorIds[0]);
    const mirrorGrandchild = writeRolloutIn(mirrorRoot, mirrorIds[2]!, mirrorIds[1]);

    codexConnector.discover(codexConnector.roots()[0]!);
    expect(codexConnector.discover({ name: 'sessions', path: mirrorRoot })).toHaveLength(3);

    vi.mocked(readdirSync).mockClear();
    await codexConnector.prepare(grandchildPath);
    await codexConnector.prepare(mirrorGrandchild);
    const walks = vi
      .mocked(readdirSync)
      .mock.calls.filter((call) => String(call[0]).startsWith(codexDir) || String(call[0]).startsWith(mirrorRoot));
    expect(walks).toHaveLength(0);

    expect(sessionIdsOf(grandchildPath)).toEqual([rootId]);
    expect(sessionIdsOf(mirrorGrandchild)).toEqual([mirrorIds[0]]);
  });

  it('resolves a file under a root not yet walked in this process from that root', async () => {
    const otherRoot = join(work, 'other', 'codex', 'sessions');
    const ids = ['codex-other-root', '019f4444-aaaa-7bbb-8ccc-000000000001', '019f4444-aaaa-7bbb-8ccc-000000000002'];
    writeRolloutIn(otherRoot, ids[0]!);
    writeRolloutIn(otherRoot, ids[1]!, ids[0]);
    const grandchild = writeRolloutIn(otherRoot, ids[2]!, ids[1]);

    await codexConnector.prepare(grandchild);
    expect(sessionIdsOf(grandchild)).toEqual([ids[0]]);
  });
});

describe('codex root changes', () => {
  it('a stale deeper root never shadows the walked root that now contains it', async () => {
    const outer = join(work, 'moved', 'codex');
    const inner = join(outer, 'sessions');
    const ids = ['codex-moved-root', '019f5555-aaaa-7bbb-8ccc-000000000001', '019f5555-aaaa-7bbb-8ccc-000000000002'];
    writeRolloutIn(inner, ids[0]!);
    codexConnector.discover({ name: 'sessions', path: inner });

    // The sessions dir setting moves up a level; new rollouts land after the old walk.
    writeRolloutIn(inner, ids[1]!, ids[0]);
    const grandchild = writeRolloutIn(inner, ids[2]!, ids[1]);
    codexConnector.discover({ name: 'sessions', path: outer });

    await codexConnector.prepare(grandchild);
    expect(sessionIdsOf(grandchild)).toEqual([ids[0]]);
  });

  it('never walks the own dir of a stray file outside every root', async () => {
    const strayDir = join(work, 'stray');
    mkdirSync(join(strayDir, 'deep'), { recursive: true });
    const stray = join(strayDir, `rollout-2026-01-03T10-00-00-${'019f6666-aaaa-7bbb-8ccc-000000000001'}.jsonl`);
    writeFileSync(stray, jsonl([{ type: 'session_meta', timestamp: ts(50), payload: { id: 'stray', cwd: '/tmp/x', thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: 'stray-parent' } } } } }]));

    vi.mocked(readdirSync).mockClear();
    await codexConnector.prepare(stray);
    const walks = vi.mocked(readdirSync).mock.calls.filter((call) => String(call[0]).startsWith(strayDir));
    expect(walks).toHaveLength(0);
  });
});
