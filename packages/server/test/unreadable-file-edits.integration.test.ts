import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dirname, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { codexId } from './golden-fixtures/codex.js';
import { sandboxUser, writeAgents } from './golden-fixtures/index.js';
import { ACME, clock, envDir, putLines } from './golden-fixtures/shared.js';
import { bumpMtime } from './helpers.js';
import { chmodStopsReads, indexedOfEach, lock, passOf, settle, startServer, unlock, type Indexed, type Server } from './unreadable-fixture.js';

vi.setConfig({ testTimeout: 120_000 });
sandboxUser();
let server: Server = await startServer();
const ids = server.connectors.map((c) => c.id);

interface Session {
  agent: string;
  /** The transcripts with edit calls, and the other ones of the session. */
  edited: string[];
  others: string[];
}
const sessions: Session[] = [];
let right: Record<string, Indexed>;
let restarted = false;

/** A run in another folder than its session, which the Codex fixture does not have. */
function writeCodexRunOfAnotherDay(): void {
  const at = clock('2026-07-11T10:00:00.000Z');
  const [id, parent] = [codexId(170), codexId(100)];
  const source = { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_role: 'explorer' } } };
  putLines(join(envDir('CODEX_SESSIONS_DIR'), '2026', '07', '11', `rollout-2026-07-11T10-00-00-${id}.jsonl`), [
    { type: 'session_meta', timestamp: at(0), payload: { id, cwd: ACME, model_provider: 'openai', thread_source: 'subagent', source } },
    { type: 'turn_context', timestamp: at(1), payload: { model: 'gpt-5.4', cwd: ACME } },
    { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check the rates.' }] } },
  ]);
}

beforeAll(async () => {
  writeAgents();
  writeCodexRunOfAnotherDay();
  await settle(server);
  right = await indexedOfEach(ids);
  for (const [agent, { files, events, edits }] of Object.entries(right)) {
    // Its transcripts are rows of one database, so they can only be unreadable together.
    if (agent === 'opencode') continue;
    const withCalls = new Set(events.filter((e) => /\b(Edit|MultiEdit|Write)\b/.test(String(e.tool_names))).map((e) => e.file_path));
    for (const id of new Set(edits.map((e) => e.session_id))) {
      const paths = files.filter((f) => f.session_id === id).map((f) => String(f.path));
      const others = paths.filter((p) => !withCalls.has(p));
      if (others.length > 0) sessions.push({ agent, edited: paths.filter((p) => withCalls.has(p)), others });
    }
  }
});
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  // A new process does not know what the edits were extracted from until it reads the files.
  if (!restarted && isDeepStrictEqual(await indexedOfEach(ids), right)) return;
  restarted = false;
  sessions.flatMap(({ edited, others }) => [...edited, ...others]).forEach(bumpMtime);
  await settle(server);
  expect(await indexedOfEach(ids)).toEqual(right);
});
afterEach(() => {
  unlock();
  vi.restoreAllMocks();
});
afterAll(() => server.closeConnection());

describe.skipIf(!chmodStopsReads)('the file edits of a session whose other transcripts change', () => {
  /** The server neither reads the files again in every pass nor asks for more passes. */
  const expectIdle = async (): Promise<void> => {
    expect(await server.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
    expect(server.hasOutdatedFiles()).toBe(false);
  };

  const parts: [string, (path: string) => string, string[]][] = [
    ['file', (path) => path, ['antigravity', 'claude-code', 'codex', 'grok', 'pi']],
    // The other agents keep the runs of a session in the folder of its transcript.
    ['folder', dirname, ['antigravity', 'codex', 'grok']],
  ];
  const restarts = ['no restart', 'a restart meanwhile', 'a restart after which it is readable'];

  it.each(restarts.flatMap((restart) => parts.map(([part, of, agents]) => ({ part, restart, of, agents }))))(
    'are there again once the $part of a transcript can be read again ($restart)',
    async ({ restart, of, agents }) => {
      const hidden = [...new Set(sessions.flatMap(({ edited }) => edited.map(of)))];
      const changed = sessions.map(({ agent, others }) => ({ agent, paths: others.filter((p) => !hidden.some((h) => p.startsWith(h + sep))) }));
      expect([...new Set(changed.filter(({ paths }) => paths.length > 0).map(({ agent }) => agent))].sort()).toEqual(agents);
      hidden.forEach((path) => lock(path));
      changed.flatMap(({ paths }) => paths).forEach(bumpMtime);
      await passOf(server);
      // An unreadable file is tried once more, and then ever less often.
      await passOf(server);
      await expectIdle();
      if (restart !== 'no restart') {
        server = await startServer(server);
        restarted = true;
      }
      if (restart === 'a restart meanwhile') {
        await passOf(server);
        await passOf(server);
        await expectIdle();
      }
      unlock();
      await settle(server);
      expect(await indexedOfEach(ids)).toEqual(right);
      await expectIdle();
    },
  );
});
