/**
 * Shared fixtures for sync-mirror tests: a sandboxed environment with one
 * local root per agent, `mirror/<machineId>/machine.json` trees, and a minimal
 * but real session per synced agent, written into a local root or a mirror
 * root alike (a mirror root has the native root's shape).
 *
 * Imports nothing from `src/` at load time (the helpers that need a server
 * module import it when called): call {@link sandboxEnv} BEFORE the first
 * dynamic import of a server module, since state paths are fixed at import.
 */

import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestOf, writeFreehandSession } from './freehand-fixture.js';

/** Every connector that syncs (`supportsSync` in data/agent-capabilities.ts). */
export const SYNCED_AGENTS = [
  'claude-code',
  'codex',
  'junie',
  'pi',
  'copilot',
  'grok',
  'antigravity',
  'freehand',
] as const;
export type SyncedAgent = (typeof SYNCED_AGENTS)[number];

/** The root name each fixture is written under (as each connector's `roots()` names it). */
export const DEFAULT_ROOT: Record<SyncedAgent, string> = {
  'claude-code': 'projects',
  codex: 'sessions',
  junie: 'sessions',
  pi: 'sessions',
  copilot: 'session-state',
  grok: 'sessions',
  antigravity: 'cli',
  freehand: 'sessions',
};

export interface Sandbox {
  work: string;
  /** CLAUDESCOPE_HOME. */
  home: string;
  /** `<home>/mirror`. */
  mirrorDir: string;
  /** The local root each synced agent's fixture goes in (Antigravity: its CLI root). */
  localRoots: Record<SyncedAgent, string>;
}

/**
 * Point every agent source, the index, and the state dir at a fresh temp dir.
 * opencode and Antigravity's desktop root point at empty paths.
 */
export function sandboxEnv(prefix = 'claudescope-mirror-'): Sandbox {
  const work = mkdtempSync(join(tmpdir(), prefix));
  const home = join(work, 'home');
  const localRoots: Record<SyncedAgent, string> = {
    'claude-code': join(work, 'local', 'claude', 'projects'),
    codex: join(work, 'local', 'codex', 'sessions'),
    junie: join(work, 'local', 'junie', 'sessions'),
    pi: join(work, 'local', 'pi', 'agent', 'sessions'),
    copilot: join(work, 'local', 'copilot', 'session-state'),
    grok: join(work, 'local', 'grok', 'sessions'),
    antigravity: join(work, 'local', 'gemini', 'antigravity-cli'),
    freehand: join(work, 'local', 'freehand', 'sessions'),
  };
  process.env.CLAUDE_PROJECTS_DIR = localRoots['claude-code'];
  process.env.CODEX_SESSIONS_DIR = localRoots.codex;
  process.env.JUNIE_SESSIONS_DIR = localRoots.junie;
  process.env.PI_SESSIONS_DIR = localRoots.pi;
  process.env.COPILOT_SESSIONS_DIR = localRoots.copilot;
  process.env.GROK_SESSIONS_DIR = localRoots.grok;
  process.env.FREEHAND_SESSIONS_DIR = localRoots.freehand;
  process.env.ANTIGRAVITY_CLI_DIR = localRoots.antigravity;
  process.env.ANTIGRAVITY_DIR = join(work, 'local', 'gemini', 'antigravity-desktop-empty');
  process.env.OPENCODE_DATA_DIR = join(work, 'local', 'opencode-empty');
  delete process.env.OPENCODE_DB_PATH;
  process.env.DUCKDB_PATH = join(work, 'index.duckdb');
  process.env.CLAUDESCOPE_HOME = home;
  process.env.REINDEX_INTERVAL_MS = '0';
  mkdirSync(home, { recursive: true });
  return { work, home, mirrorDir: join(home, 'mirror'), localRoots };
}

/**
 * Create `mirror/<dirName>/machine.json`. `content` is written as JSON, or
 * verbatim when a string (for torn or hand-made files); `null` writes no file.
 * Returns the machine dir.
 */
export function writeMirrorMachine(
  mirrorDir: string,
  dirName: string,
  content: { id: string; name?: string } | string | null = { id: dirName, name: `host-${dirName.slice(0, 4)}` },
): string {
  const dir = join(mirrorDir, dirName);
  mkdirSync(dir, { recursive: true });
  if (content !== null) {
    writeFileSync(
      join(dir, 'machine.json'),
      typeof content === 'string' ? content : `${JSON.stringify(content)}\n`,
    );
  }
  return dir;
}

/** `mirror/<machineId>/<agent>/<rootName>/` — the mirror counterpart of a local root. */
export function mirrorRoot(
  mirrorDir: string,
  machineId: string,
  agent: SyncedAgent,
  rootName: string = DEFAULT_ROOT[agent],
): string {
  return join(mirrorDir, machineId, agent, rootName);
}

/** Run a query on the shared index connection. */
export async function rows(sql: string): Promise<Record<string, unknown>[]> {
  const { getConnection, queryRows } = await import('../src/db/duckdb.js');
  return queryRows(await getConnection(), sql);
}

/** Run `fn` with `agent`'s discover() throwing for roots matching `which`. */
export async function withThrowingDiscover(
  agent: string,
  which: (rootPath: string) => boolean,
  fn: () => Promise<void>,
): Promise<void> {
  const { connectors } = await import('../src/connectors/registry.js');
  const connector = connectors.find((c) => c.id === agent)!;
  const real = connector.discover;
  connector.discover = (root) => {
    if (which(root.path)) throw new Error('transient root failure');
    return real(root);
  };
  try {
    await fn();
  } finally {
    connector.discover = real;
  }
}

export interface SessionSpec {
  /** The id the indexer keys the session by. */
  sessionId: string;
  cwd?: string;
  /** The user prompt; also a handy search needle. */
  prompt?: string;
}

export const jsonl = (rows: unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const iso = (s: number): string => new Date(Date.UTC(2026, 5, 1, 10, 0, s)).toISOString();

/**
 * Write one minimal session of `agent` under `root` (a local root or a
 * {@link mirrorRoot}). Several sessions may share a root: Junie's
 * `index.jsonl` and Antigravity's `history.jsonl` are appended to. Returns
 * the transcript path the indexer records for it.
 */
export function writeAgentSession(agent: SyncedAgent, root: string, spec: SessionSpec): string {
  const cwd = spec.cwd ?? '/tmp/mirrorproj';
  const prompt = spec.prompt ?? `prompt for ${spec.sessionId}`;
  const id = spec.sessionId;
  switch (agent) {
    case 'claude-code': {
      const dir = join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `${id}.jsonl`);
      const base = { sessionId: id, cwd, isSidechain: false };
      writeFileSync(
        file,
        jsonl([
          { ...base, type: 'user', uuid: `${id}-u1`, parentUuid: null, timestamp: iso(0), message: { role: 'user', content: prompt } },
          {
            ...base,
            type: 'assistant',
            uuid: `${id}-a1`,
            parentUuid: `${id}-u1`,
            timestamp: iso(1),
            message: {
              id: `msg-${id}`,
              role: 'assistant',
              model: 'claude-opus-4-8',
              content: [{ type: 'text', text: 'done' }],
              usage: { input_tokens: 100, output_tokens: 50 },
            },
          },
        ]),
      );
      return file;
    }
    case 'codex': {
      return writeCodexRollout(root, id, [
        { type: 'session_meta', timestamp: iso(0), payload: { id, cwd, cli_version: '0.122.0', model_provider: 'openai' } },
        { type: 'turn_context', timestamp: iso(1), payload: { model: 'gpt-5.4', cwd } },
        { type: 'response_item', timestamp: iso(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
        { type: 'response_item', timestamp: iso(3), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } },
        { type: 'event_msg', timestamp: iso(4), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 } }, rate_limits: {} } },
      ]);
    }
    case 'junie': {
      const dir = join(root, id);
      mkdirSync(dir, { recursive: true });
      appendFileSync(
        join(root, 'index.jsonl'),
        jsonl([{ sessionId: id, createdAt: Date.parse(iso(0)), updatedAt: Date.parse(iso(5)), projectDir: cwd, taskName: prompt }]),
      );
      const file = join(dir, 'events.jsonl');
      writeFileSync(
        file,
        jsonl([
          { kind: 'UserPromptEvent', prompt },
          { kind: 'SendToAgentEvent' },
          {
            kind: 'SessionA2uxEvent',
            event: {
              state: 'IN_PROGRESS',
              agentEvent: {
                kind: 'LlmResponseMetadataEvent',
                modelUsage: [{ model: 'claude-haiku-4-5-20251001', inputTokens: 100, outputTokens: 50, cacheInputTokens: 0, cacheCreateTokens: 0, time: 0 }],
              },
            },
            timestampMs: Date.parse(iso(2)),
          },
        ]),
      );
      return file;
    }
    case 'pi': {
      const dir = join(root, `--${cwd.replace(/^\//, '').replace(/\//g, '-')}--`);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `2026-06-01T10-00-00-000Z_${id}.jsonl`);
      writeFileSync(
        file,
        jsonl([
          { type: 'session', version: 3, id, timestamp: iso(0), cwd },
          { type: 'message', id: `${id}-u1`, parentId: null, timestamp: iso(1), message: { role: 'user', content: [{ type: 'text', text: prompt }] } },
          {
            type: 'message',
            id: `${id}-a1`,
            parentId: `${id}-u1`,
            timestamp: iso(2),
            message: { role: 'assistant', model: 'gpt-5.4-mini', provider: 'openai', content: [{ type: 'text', text: 'done' }], usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 } },
          },
        ]),
      );
      return file;
    }
    case 'copilot': {
      const dir = join(root, id);
      mkdirSync(dir, { recursive: true });
      let n = 0;
      const ev = (type: string, data: unknown) => ({ type, data, id: `${id}-e${n}`, timestamp: iso(n++), parentId: null });
      const file = join(dir, 'events.jsonl');
      writeFileSync(
        file,
        jsonl([
          ev('session.start', { sessionId: id, copilotVersion: '1.0.62', context: { cwd } }),
          ev('user.message', { content: prompt }),
          ev('assistant.message', { messageId: `${id}-m1`, model: 'gpt-5-mini', content: 'done' }),
          ev('session.shutdown', { tokenDetails: { input: { tokenCount: 100 }, output: { tokenCount: 50 } } }),
        ]),
      );
      writeFileSync(join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${cwd}\nname: ${prompt}\n`);
      return file;
    }
    case 'grok': {
      const dir = join(root, encodeURIComponent(cwd), id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'summary.json'),
        JSON.stringify({ info: { id, cwd }, created_at: iso(0), updated_at: iso(5), current_model_id: 'grok-4.5' }),
      );
      const file = join(dir, 'chat_history.jsonl');
      writeFileSync(
        file,
        jsonl([
          { type: 'user', prompt_index: 0, content: [{ type: 'text', text: `<user_query>\n${prompt}\n</user_query>` }] },
          { type: 'assistant', content: 'done', model_id: 'grok-4.5' },
        ]),
      );
      return file;
    }
    case 'antigravity': {
      const dir = join(root, 'brain', id, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const step = (i: number, source: string, type: string, extra: Record<string, unknown>) => ({
        step_index: i,
        source,
        type,
        status: 'DONE',
        created_at: iso(i),
        ...extra,
      });
      const file = join(dir, 'transcript_full.jsonl');
      writeFileSync(
        file,
        jsonl([
          step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }),
          step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'done' }),
        ]),
      );
      appendFileSync(
        join(root, 'history.jsonl'),
        jsonl([{ display: prompt, timestamp: Date.parse(iso(0)), workspace: cwd, conversationId: id }]),
      );
      return file;
    }
    case 'freehand': {
      const sec = (s: number): number => Date.parse(iso(s)) / 1000;
      return writeFreehandSession(
        root,
        id,
        [
          { ts: sec(1), turn: 0, kind: 'user', text: prompt, images: 0 },
          { ts: sec(2), turn: 1, kind: 'model_call', request: requestOf(id), model: 'gpt-5.4', input_tokens: 100, output_tokens: 50 },
          { ts: sec(3), turn: 1, kind: 'assistant', text: 'done' },
        ],
        { info: { cwd, project: cwd }, created: iso(0) },
      );
    }
  }
}

function writeCodexRollout(root: string, id: string, rows: unknown[]): string {
  const dir = join(root, '2026', '06', '01');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-06-01T10-00-00-${id}.jsonl`);
  writeFileSync(file, jsonl(rows));
  return file;
}

/**
 * A Codex parent that spawns one subagent, and the child's own rollout naming
 * the parent in its `session_meta` — the child re-keys under the parent's id
 * only when both resolve within the same root. Returns both paths.
 */
export function writeCodexSubagentPair(
  root: string,
  spec: { parentId: string; childId: string; cwd?: string },
): { parent: string; child: string } {
  const cwd = spec.cwd ?? '/tmp/mirrorproj';
  const { parentId, childId } = spec;
  const parent = writeCodexRollout(root, parentId, [
    { type: 'session_meta', timestamp: iso(0), payload: { id: parentId, cwd, cli_version: '0.122.0', model_provider: 'openai' } },
    { type: 'turn_context', timestamp: iso(1), payload: { model: 'gpt-5.4', cwd } },
    { type: 'response_item', timestamp: iso(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'delegate the scan' }] } },
    { type: 'response_item', timestamp: iso(3), payload: { type: 'function_call', name: 'spawn_agent', arguments: '{"agent_type":"explorer","message":"Scan the repo."}', call_id: 'call_spawn_mirror' } },
    { type: 'response_item', timestamp: iso(4), payload: { type: 'function_call_output', call_id: 'call_spawn_mirror', output: JSON.stringify({ agent_id: childId }) } },
    { type: 'response_item', timestamp: iso(9), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'scan delegated' }] } },
  ]);
  const child = writeCodexRollout(root, childId, [
    {
      type: 'session_meta',
      timestamp: iso(5),
      payload: {
        id: childId,
        cwd,
        thread_source: 'subagent',
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_nickname: 'Scout', agent_role: 'explorer' } } },
      },
    },
    { type: 'turn_context', timestamp: iso(5), payload: { model: 'gpt-5.4', cwd } },
    { type: 'response_item', timestamp: iso(6), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Scan the repo.' }] } },
    { type: 'response_item', timestamp: iso(7), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'scanned' }] } },
  ]);
  return { parent, child };
}
