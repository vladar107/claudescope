/**
 * Multi-root indexing: transcripts under `mirror/<machineId>/<agent>/<root>/`
 * index as sessions of that machine, next to the local ones.
 *
 * The edges that matter:
 *   - every synced connector reads a mirror root in its native shape, and
 *     Codex resolves subagent linkage inside the mirror root;
 *   - discovery failures are isolated per (connector, machine): one side
 *     throwing preserves its own sessions without freezing the other side's
 *     deletions;
 *   - a present machine dir with a torn `machine.json` is a failure, not a
 *     deletion (sessions AND normalize cache survive); only an absent dir is;
 *   - untrusted `machine.json` content (id ≠ dir, or the local id) is skipped;
 *   - the local identity is owner-only and stable;
 *   - a single-machine index looks exactly as before plus one `machines` row.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SYNCED_AGENTS,
  mirrorRoot,
  rows,
  sandboxEnv,
  withThrowingDiscover,
  writeAgentSession,
  writeCodexSubagentPair,
  writeMirrorMachine,
  type SyncedAgent,
} from './mirror-fixture.js';

const box = sandboxEnv();
process.env.CLAUDESCOPE_MACHINE_NAME = 'local-box';

const { reindex } = await import('../src/data/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { connectors } = await import('../src/connectors/registry.js');
const { connectorsWithSync, connectorsWithoutSync } = await import('../src/data/agent-capabilities.js');
const { loadMachineIdentity, localMachine, resetLocalMachineForTests } = await import('../src/machine.js');
const { MACHINE_IDENTITY_PATH, MIRROR_DIR } = await import('../src/config.js');
const { ndjsonCache } = await import('../src/connectors/ndjson-cache.js');

const M1 = randomUUID();
const M2 = randomUUID();

const localId = (): string => localMachine().id;

async function sessionMachines(): Promise<Map<string, string>> {
  const r = await rows('SELECT id, machine_id FROM sessions');
  return new Map(r.map((x) => [String(x.id), String(x.machine_id)]));
}

const localSessionId = (agent: SyncedAgent): string => `local-${agent}`;
const m1SessionId = (agent: SyncedAgent): string => `m1-${agent}`;

const cacheFileOf = (agent: string, sourcePath: string): string => ndjsonCache(agent).path(sourcePath);

const isMirror = (p: string): boolean => p.startsWith(MIRROR_DIR);

const localFiles = new Map<SyncedAgent, string>();

beforeAll(async () => {
  for (const agent of SYNCED_AGENTS) {
    localFiles.set(agent, writeAgentSession(agent, box.localRoots[agent], { sessionId: localSessionId(agent) }));
  }
  await reindex();
});

afterAll(async () => {
  await closeConnection();
  rmSync(box.work, { recursive: true, force: true });
});

describe('connector classification', () => {
  it('declares every connector as synced or not, exactly once', () => {
    const synced = new Set(connectorsWithSync());
    const unsynced = new Set(connectorsWithoutSync());
    for (const c of connectors) {
      expect(synced.has(c.id) !== unsynced.has(c.id), c.id).toBe(true);
    }
    expect([...synced].sort()).toEqual([...SYNCED_AGENTS].sort());
  });
});

describe('local identity', () => {
  it.skipIf(process.platform === 'win32')('is owner-only', () => {
    localId();
    expect(statSync(MACHINE_IDENTITY_PATH).mode & 0o777).toBe(0o600);
  });

  it('is stable across loads and processes', () => {
    const first = loadMachineIdentity();
    resetLocalMachineForTests();
    expect(localMachine().id).toBe(first.id);
    expect(loadMachineIdentity()).toEqual(first);
    expect(localMachine().name).toBe('local-box');
  });

  it('replaces an invalid identity file, keeping the old content as .bak', () => {
    const path = join(box.work, 'other-machine.json');
    writeFileSync(path, '{"id": "not-a-uuid"');
    const fresh = loadMachineIdentity(path);
    expect(readFileSync(`${path}.bak`, 'utf8')).toBe('{"id": "not-a-uuid"');
    expect(loadMachineIdentity(path)).toEqual(fresh);
  });
});

describe('single-machine index', () => {
  it('has one local machines row and one session per local transcript', async () => {
    expect(existsSync(MIRROR_DIR)).toBe(false);
    expect(await rows('SELECT id, name, is_local FROM machines')).toEqual([
      { id: localId(), name: 'local-box', is_local: true },
    ]);
    const sessions = await sessionMachines();
    expect([...sessions.keys()].sort()).toEqual(SYNCED_AGENTS.map(localSessionId).sort());
    expect(new Set(sessions.values())).toEqual(new Set([localId()]));
    const files = await rows('SELECT DISTINCT machine_id FROM files');
    expect(files).toEqual([{ machine_id: localId() }]);
  });

  it('tags a session that is never the first in its file', async () => {
    const dir = join(box.localRoots['claude-code'], '-tmp-two');
    mkdirSync(dir, { recursive: true });
    const row = (sessionId: string, n: number) => ({
      type: 'user',
      sessionId,
      uuid: `${sessionId}-u${n}`,
      parentUuid: null,
      cwd: '/tmp/two',
      timestamp: new Date(Date.UTC(2026, 5, 2, 10, 0, n)).toISOString(),
      message: { role: 'user', content: `hello ${n}` },
    });
    const file = join(dir, 'two-sessions.jsonl');
    writeFileSync(file, [row('two-a', 0), row('two-b', 1)].map((r) => JSON.stringify(r)).join('\n') + '\n');
    await reindex();
    const sessions = await sessionMachines();
    expect(sessions.get('two-a')).toBe(localId());
    expect(sessions.get('two-b')).toBe(localId());
    rmSync(file);
    await reindex();
  });
});

describe('mirror roots', () => {
  beforeAll(async () => {
    writeMirrorMachine(box.mirrorDir, M1, { id: M1, name: 'laptop' });
    for (const agent of SYNCED_AGENTS) {
      writeAgentSession(agent, mirrorRoot(box.mirrorDir, M1, agent), { sessionId: m1SessionId(agent) });
    }
    writeCodexSubagentPair(mirrorRoot(box.mirrorDir, M1, 'codex'), {
      parentId: 'm1-codex-parent',
      childId: 'm1-codex-child',
    });
    await reindex();
  });

  it('indexes every synced agent under the mirror machine id', async () => {
    const sessions = await sessionMachines();
    for (const agent of SYNCED_AGENTS) {
      expect(sessions.get(m1SessionId(agent)), agent).toBe(M1);
      expect(sessions.get(localSessionId(agent)), agent).toBe(localId());
    }
    const connectorOf = await rows(`SELECT id, connector_id FROM sessions WHERE machine_id = '${M1}'`);
    for (const agent of SYNCED_AGENTS) {
      expect(connectorOf).toContainEqual({ id: m1SessionId(agent), connector_id: agent });
    }
  });

  it('lists the mirror machine beside the local one', async () => {
    expect(await rows('SELECT id, name, is_local FROM machines ORDER BY is_local DESC')).toEqual([
      { id: localId(), name: 'local-box', is_local: true },
      { id: M1, name: 'laptop', is_local: false },
    ]);
  });

  it('links a Codex subagent inside the mirror root', async () => {
    const sessions = await sessionMachines();
    expect(sessions.get('m1-codex-parent')).toBe(M1);
    expect(sessions.has('m1-codex-child')).toBe(false);
    const child = await rows(
      `SELECT DISTINCT session_id, is_sidechain FROM events WHERE file_path LIKE '%m1-codex-child%'`,
    );
    expect(child).toEqual([{ session_id: 'm1-codex-parent', is_sidechain: true }]);
  });

  it('never reads a mirror root for a connector that does not sync', async () => {
    const unsynced = connectorsWithoutSync();
    const seen = await rows(
      `SELECT count(*) AS n FROM files WHERE machine_id <> '${localId()}' AND connector_id IN (${unsynced.map((c) => `'${c}'`).join(', ')})`,
    );
    expect(Number(seen[0]!.n)).toBe(0);
  });
});

describe('failure isolation per (connector, machine)', () => {
  it('a throwing mirror root keeps both sides, and local deletions still apply', async () => {
    const extra = writeAgentSession('codex', box.localRoots.codex, { sessionId: 'local-codex-extra' });
    await reindex();
    expect((await sessionMachines()).get('local-codex-extra')).toBe(localId());

    await withThrowingDiscover('codex', isMirror, async () => {
      rmSync(extra);
      await reindex();
      const sessions = await sessionMachines();
      expect(sessions.get(m1SessionId('codex'))).toBe(M1);
      expect(sessions.get('m1-codex-parent')).toBe(M1);
      expect(sessions.get(localSessionId('codex'))).toBe(localId());
      expect(sessions.has('local-codex-extra')).toBe(false);
    });
  });

  it('a throwing local root keeps both sides, and mirror deletions still apply', async () => {
    const extra = writeAgentSession('codex', mirrorRoot(box.mirrorDir, M1, 'codex'), {
      sessionId: 'm1-codex-extra',
    });
    await reindex();
    expect((await sessionMachines()).get('m1-codex-extra')).toBe(M1);

    await withThrowingDiscover('codex', (p) => !isMirror(p), async () => {
      rmSync(extra);
      await reindex();
      const sessions = await sessionMachines();
      expect(sessions.get(localSessionId('codex'))).toBe(localId());
      expect(sessions.get(m1SessionId('codex'))).toBe(M1);
      expect(sessions.has('m1-codex-extra')).toBe(false);
    });
  });
});

describe('failure isolation per (connector, machine), unreadable mirror dir', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an agent dir that cannot be stat-ed fails the pair instead of pruning it',
    async () => {
      const agentDir = join(box.mirrorDir, M1, 'claude-code');
      chmodSync(agentDir, 0o000);
      try {
        await reindex();
        expect((await sessionMachines()).get(m1SessionId('claude-code'))).toBe(M1);
      } finally {
        chmodSync(agentDir, 0o755);
      }
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a root that cannot be listed fails the pair instead of pruning it',
    async () => {
      const root = mirrorRoot(box.mirrorDir, M1, 'claude-code');
      chmodSync(root, 0o000);
      try {
        await reindex();
        expect((await sessionMachines()).get(m1SessionId('claude-code'))).toBe(M1);
      } finally {
        chmodSync(root, 0o755);
      }
    },
  );
});

describe('a source dir pointed inside the mirror', () => {
  it('indexes the shared file once, as local, and goes idle', async () => {
    const saved = process.env.CLAUDE_PROJECTS_DIR;
    process.env.CLAUDE_PROJECTS_DIR = mirrorRoot(box.mirrorDir, M1, 'claude-code');
    try {
      await reindex();
      expect((await sessionMachines()).get(m1SessionId('claude-code'))).toBe(localId());
      expect((await reindex()).reindexed).toBe(0);
    } finally {
      process.env.CLAUDE_PROJECTS_DIR = saved;
    }
    await reindex();
    const sessions = await sessionMachines();
    expect(sessions.get(m1SessionId('claude-code'))).toBe(M1);
    expect(sessions.get(localSessionId('claude-code'))).toBe(localId());
  });
});

describe('untrusted machine.json', () => {
  it('skips an oversized machine.json', async () => {
    const dir = randomUUID();
    writeMirrorMachine(box.mirrorDir, dir, { id: dir, name: 'x'.repeat(5000) });
    writeAgentSession('claude-code', mirrorRoot(box.mirrorDir, dir, 'claude-code'), { sessionId: 'oversized-session' });
    await reindex();
    expect((await sessionMachines()).has('oversized-session')).toBe(false);
    rmSync(join(box.mirrorDir, dir), { recursive: true });
  });

  it('strips control, format, and separator characters from the name', async () => {
    const dir = randomUUID();
    writeMirrorMachine(box.mirrorDir, dir, { id: dir, name: 'lap\u0000to\u001bp\n‮​  ' });
    try {
      await reindex();
      expect(await rows(`SELECT name FROM machines WHERE id = '${dir}'`)).toEqual([{ name: 'laptop' }]);
    } finally {
      rmSync(join(box.mirrorDir, dir), { recursive: true });
      await reindex();
    }
  });

  it('skips a dir whose machine.json names another id', async () => {
    const dir = randomUUID();
    writeMirrorMachine(box.mirrorDir, dir, { id: randomUUID(), name: 'impostor' });
    writeAgentSession('claude-code', mirrorRoot(box.mirrorDir, dir, 'claude-code'), { sessionId: 'impostor-session' });
    await reindex();
    expect((await sessionMachines()).has('impostor-session')).toBe(false);
    expect(await rows(`SELECT id FROM machines WHERE id = '${dir}'`)).toEqual([]);
    rmSync(join(box.mirrorDir, dir), { recursive: true });
  });

  it('skips a dir named after the local machine', async () => {
    writeMirrorMachine(box.mirrorDir, localId(), { id: localId(), name: 'echo' });
    writeAgentSession('claude-code', mirrorRoot(box.mirrorDir, localId(), 'claude-code'), { sessionId: 'echo-session' });
    await reindex();
    expect((await sessionMachines()).has('echo-session')).toBe(false);
    expect(await rows(`SELECT name FROM machines WHERE id = '${localId()}'`)).toEqual([{ name: 'local-box' }]);
    rmSync(join(box.mirrorDir, localId()), { recursive: true });
  });
});

describe('a torn machine.json', () => {
  let junieFile: string;
  let codexFile: string;
  let localExtra: string;

  beforeAll(async () => {
    localExtra = writeAgentSession('codex', box.localRoots.codex, { sessionId: 'local-codex-swept' });
    writeMirrorMachine(box.mirrorDir, M2, { id: M2, name: 'desktop' });
    junieFile = writeAgentSession('junie', mirrorRoot(box.mirrorDir, M2, 'junie'), { sessionId: 'm2-junie' });
    codexFile = writeAgentSession('codex', mirrorRoot(box.mirrorDir, M2, 'codex'), { sessionId: 'm2-codex' });
    await reindex();
  });

  it('indexes the machine while its machine.json is valid', async () => {
    const sessions = await sessionMachines();
    expect(sessions.get('m2-junie')).toBe(M2);
    expect(sessions.get('m2-codex')).toBe(M2);
    expect(existsSync(cacheFileOf('junie', junieFile))).toBe(true);
    expect(existsSync(cacheFileOf('codex', codexFile))).toBe(true);
    expect(existsSync(cacheFileOf('codex', localExtra))).toBe(true);
  });

  it('keeps its sessions, cache, and machines row while torn, even for files removed meanwhile', async () => {
    writeFileSync(join(box.mirrorDir, M2, 'machine.json'), `{"id":"${M2}","na`);
    rmSync(codexFile);
    rmSync(localExtra);
    await reindex();
    // The sweep goes on for every file that is not preserved.
    expect((await sessionMachines()).has('local-codex-swept')).toBe(false);
    expect(existsSync(cacheFileOf('codex', localExtra))).toBe(false);
    const sessions = await sessionMachines();
    expect(sessions.get('m2-junie')).toBe(M2);
    expect(sessions.get('m2-codex')).toBe(M2);
    expect(existsSync(cacheFileOf('junie', junieFile))).toBe(true);
    expect(existsSync(cacheFileOf('codex', codexFile))).toBe(true);
    expect(await rows(`SELECT name FROM machines WHERE id = '${M2}'`)).toEqual([{ name: 'desktop' }]);
    // Other machines prune as usual meanwhile.
    expect(sessions.get(m1SessionId('junie'))).toBe(M1);
  });

  it('keeps them when machine.json is missing altogether', async () => {
    rmSync(join(box.mirrorDir, M2, 'machine.json'));
    await reindex();
    expect((await sessionMachines()).get('m2-junie')).toBe(M2);
  });

  it('applies the removal once the file is valid again', async () => {
    writeMirrorMachine(box.mirrorDir, M2, { id: M2, name: 'desktop' });
    await reindex();
    const sessions = await sessionMachines();
    expect(sessions.get('m2-junie')).toBe(M2);
    expect(sessions.has('m2-codex')).toBe(false);
    expect(existsSync(cacheFileOf('codex', codexFile))).toBe(false);
  });

  it('drops the machine, its sessions, and its cache when the dir is gone', async () => {
    rmSync(join(box.mirrorDir, M2), { recursive: true });
    await reindex();
    expect((await sessionMachines()).has('m2-junie')).toBe(false);
    expect(existsSync(cacheFileOf('junie', junieFile))).toBe(false);
    expect(await rows(`SELECT id FROM machines WHERE id = '${M2}'`)).toEqual([]);
  });
});

describe('a re-created local identity', () => {
  it('still preserves local sessions tagged with the old id when local discovery fails', async () => {
    const oldId = localId();
    writeFileSync(MACHINE_IDENTITY_PATH, '{"torn"');
    resetLocalMachineForTests();
    expect(localId()).not.toBe(oldId);

    await withThrowingDiscover('codex', (p) => !isMirror(p), async () => {
      await reindex();
      const owner = await rows(
        `SELECT machine_id FROM files WHERE path = '${localFiles.get('codex')!.replace(/'/g, "''")}'`,
      );
      expect(owner).toEqual([{ machine_id: oldId }]);
      expect((await sessionMachines()).has(localSessionId('codex'))).toBe(true);
    });

    await reindex();
    expect((await sessionMachines()).get(localSessionId('codex'))).toBe(localId());
  });
});
