/**
 * One copy per session wins: when the same session id is indexed from files
 * of two machines, only the higher-priority machine's copy counts (local
 * first, then remote by machine id ascending).
 *
 * The edges that matter:
 *   - both load orders end at exactly the local-only index (transcript,
 *     counts, cost, size), and a losing load never overwrites the title;
 *   - a session spread over several files (Claude Code subagent files, a
 *     Codex child rollout re-keyed under its root thread) loses as a unit;
 *   - removing the winning copy brings the shadowed one back, even when the
 *     shadowed copy's root fails discovery on the removal pass;
 *   - between two remote copies the lower machine id wins.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { jsonl } from './helpers.js';
import {
  mirrorRoot,
  rows,
  sandboxEnv,
  withThrowingDiscover,
  writeAgentSession,
  writeCodexSubagentPair,
  writeMirrorMachine,
} from './mirror-fixture.js';

const box = sandboxEnv('claudescope-shadow-');

const { reindex } = await import('../src/data/index.js');
const { closeConnection } = await import('../src/db/duckdb.js');
const { localMachine } = await import('../src/machine.js');
const { MIRROR_DIR } = await import('../src/config.js');

const [M_LOW, M_HIGH] = [randomUUID(), randomUUID()].sort();
const M1 = M_LOW;

let app: FastifyInstance;

beforeAll(async () => {
  writeMirrorMachine(box.mirrorDir, M_LOW);
  writeMirrorMachine(box.mirrorDir, M_HIGH);
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection();
  rmSync(box.work, { recursive: true, force: true });
});

const ts = (s: number): string => new Date(Date.UTC(2026, 5, 3, 9, 0, s)).toISOString();
const claudeRoot = (machine: string | null): string =>
  machine === null ? box.localRoots['claude-code'] : mirrorRoot(box.mirrorDir, machine, 'claude-code');

/**
 * A Claude Code session: main transcript with a title, a tool call, and an
 * `Agent` spawn, plus (optionally) its subagent file. `extra` adds a turn so
 * two copies differ in every count. Returns every path written.
 */
function writeClaudeSession(
  root: string,
  id: string,
  opts: { title: string; extra?: boolean; subagent?: boolean },
): string[] {
  const dir = join(root, '-tmp-shadowproj');
  mkdirSync(dir, { recursive: true });
  const base = { sessionId: id, cwd: '/tmp/shadowproj', isSidechain: false };
  const assistant = (uuid: string, parent: string, s: number, content: unknown[], out: number) => ({
    ...base,
    type: 'assistant',
    uuid: `${id}-${uuid}`,
    parentUuid: `${id}-${parent}`,
    timestamp: ts(s),
    message: {
      id: `msg-${id}-${uuid}`,
      role: 'assistant',
      model: 'claude-opus-4-8',
      content,
      usage: { input_tokens: 100, output_tokens: out },
    },
  });
  const main = [
    { type: 'ai-title', sessionId: id, aiTitle: opts.title },
    { ...base, type: 'user', uuid: `${id}-u1`, parentUuid: null, timestamp: ts(0), message: { role: 'user', content: `start ${id}` } },
    assistant('a1', 'u1', 1, [
      { type: 'tool_use', id: `${id}-t1`, name: 'Bash', input: { command: 'ls' } },
      { type: 'tool_use', id: `${id}-t2`, name: 'Agent', input: { description: 'Explore the code', subagent_type: 'Explore', prompt: 'explore please' } },
    ], 40),
    { ...base, type: 'user', uuid: `${id}-u2`, parentUuid: `${id}-a1`, timestamp: ts(9), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `${id}-t1`, content: 'a b' }, { type: 'tool_result', tool_use_id: `${id}-t2`, content: 'explored' }] } },
    assistant('a2', 'u2', 10, [{ type: 'text', text: 'done' }], 20),
  ];
  if (opts.extra) {
    main.push(
      { ...base, type: 'user', uuid: `${id}-u3`, parentUuid: `${id}-a2`, timestamp: ts(20), message: { role: 'user', content: 'one more' } },
      assistant('a3', 'u3', 21, [{ type: 'text', text: 'more' }], 999),
    );
  }
  const mainPath = join(dir, `${id}.jsonl`);
  writeFileSync(mainPath, jsonl(main));
  const paths = [mainPath];
  if (opts.subagent) {
    const subDir = join(dir, id, 'subagents');
    mkdirSync(subDir, { recursive: true });
    const sub = { sessionId: id, cwd: '/tmp/shadowproj', isSidechain: true, agentId: 'ex01' };
    const subPath = join(subDir, 'agent-ex01.jsonl');
    writeFileSync(
      subPath,
      jsonl([
        { ...sub, type: 'user', uuid: `${id}-s-u1`, parentUuid: null, timestamp: ts(2), message: { role: 'user', content: 'explore please' } },
        { ...sub, type: 'assistant', uuid: `${id}-s-a1`, parentUuid: `${id}-s-u1`, timestamp: ts(5), message: { id: `msg-${id}-s-a1`, role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: `${id}-g1`, name: 'Grep', input: {} }], usage: { input_tokens: 70, output_tokens: 30 } } },
      ]),
    );
    const metaPath = join(subDir, 'agent-ex01.meta.json');
    writeFileSync(metaPath, JSON.stringify({ agentType: 'Explore', description: 'Explore the code' }));
    paths.push(subPath, metaPath);
  }
  return paths;
}

/** Everything a reader sees of one session: its derived row and its transcript. */
async function view(id: string): Promise<{ row: Record<string, unknown>; detail: unknown }> {
  const found = await rows(`
    SELECT id, title, message_count, tool_call_count, total_tokens, total_cost_usd,
           size_bytes, has_sidechain, machine_id
    FROM sessions WHERE id = '${id}'`);
  expect(found).toHaveLength(1);
  const res = await app.inject({ method: 'GET', url: `/api/sessions/${id}` });
  expect(res.statusCode).toBe(200);
  return { row: found[0]!, detail: res.json() };
}

async function sessionEventFiles(id: string): Promise<string[]> {
  const r = await rows(`SELECT DISTINCT file_path FROM events WHERE session_id = '${id}' ORDER BY 1`);
  return r.map((x) => String(x.file_path));
}

async function shadowedFiles(id: string): Promise<string[]> {
  const r = await rows(`SELECT file_path FROM shadowed_sessions WHERE session_id = '${id}' ORDER BY 1`);
  return r.map((x) => String(x.file_path));
}

const jsonlOnly = (paths: string[]): string[] => paths.filter((p) => p.endsWith('.jsonl')).sort();

describe('local copy, then a mirror copy', () => {
  const id = 'shadow-local-first';
  let localOnly: Awaited<ReturnType<typeof view>>;
  let local: string[];
  let mirror: string[];

  beforeAll(async () => {
    local = writeClaudeSession(claudeRoot(null), id, { title: 'Local title', subagent: true });
    await reindex();
    localOnly = await view(id);
    mirror = writeClaudeSession(claudeRoot(M1), id, { title: 'Mirror title', subagent: true, extra: true });
    await reindex();
  });

  it('indexes the session once, exactly as the local-only index', async () => {
    expect(localOnly.row.machine_id).toBe(localMachine().id);
    expect(await view(id)).toEqual(localOnly);
    expect(await sessionEventFiles(id)).toEqual(jsonlOnly(local));
  });

  it('records every mirror file as shadowed, with no session on its files row', async () => {
    expect(await shadowedFiles(id)).toEqual(jsonlOnly(mirror));
    const files = await rows(
      `SELECT session_id FROM files WHERE path IN (${jsonlOnly(mirror).map((p) => `'${p}'`).join(', ')})`,
    );
    expect(files).toEqual([{ session_id: null }, { session_id: null }]);
  });

  it('keeps the winning title when the losing copy reloads', async () => {
    writeFileSync(mirror[0]!, `${JSON.stringify({ type: 'ai-title', sessionId: id, aiTitle: 'Mirror retitled' })}\n`, {
      flag: 'a',
    });
    await reindex();
    expect((await view(id)).row.title).toBe('Local title');
    expect(await shadowedFiles(id)).toEqual(jsonlOnly(mirror));
  });

  it('keeps the winning title against a mirror file that only titles the session', async () => {
    const [carrier] = writeClaudeSession(claudeRoot(M_HIGH), 'shadow-title-carrier', { title: 'Carrier title' });
    writeFileSync(carrier!, `${JSON.stringify({ type: 'ai-title', sessionId: id, aiTitle: 'Hijacked title' })}\n`, {
      flag: 'a',
    });
    await reindex();
    expect((await view(id)).row.title).toBe('Local title');
    expect((await view('shadow-title-carrier')).row.title).toBe('Carrier title');
    rmSync(carrier!);
    await reindex();
  });

  it('brings the mirror copy back once the local copy is removed', async () => {
    for (const p of local) rmSync(p);
    await reindex();
    const { row } = await view(id);
    expect(row.machine_id).toBe(M1);
    expect(row.title).toBe('Mirror retitled');
    expect(row.has_sidechain).toBe(true);
    expect(await sessionEventFiles(id)).toEqual(jsonlOnly(mirror));
    expect(await shadowedFiles(id)).toEqual([]);
  });
});

describe('mirror copy, then a local copy', () => {
  const id = 'shadow-mirror-first';
  let mirror: string[];
  let local: string[];

  beforeAll(async () => {
    mirror = writeClaudeSession(claudeRoot(M1), id, { title: 'Mirror title', subagent: true, extra: true });
    await reindex();
  });

  it('indexes the mirror copy while it is the only one', async () => {
    const { row } = await view(id);
    expect(row.machine_id).toBe(M1);
    expect(row.title).toBe('Mirror title');
  });

  it('replaces it with the local copy, exactly as the local-only index', async () => {
    local = writeClaudeSession(claudeRoot(null), id, { title: 'Local title', subagent: true });
    await reindex();
    const both = await view(id);
    expect(both.row.machine_id).toBe(localMachine().id);
    expect(both.row.title).toBe('Local title');
    expect(await sessionEventFiles(id)).toEqual(jsonlOnly(local));
    expect(await shadowedFiles(id)).toEqual(jsonlOnly(mirror));

    for (const p of mirror) rmSync(p);
    await reindex();
    expect(await view(id)).toEqual(both);
  });
});

describe('a session spread over several files', () => {
  it('loses as a unit when the winning copy has no subagent file', async () => {
    const id = 'shadow-unit-claude';
    const mirror = writeClaudeSession(claudeRoot(M1), id, { title: 'Mirror title', subagent: true });
    await reindex();
    expect((await view(id)).row.has_sidechain).toBe(true);

    const local = writeClaudeSession(claudeRoot(null), id, { title: 'Local title' });
    await reindex();
    const { row } = await view(id);
    expect(row.has_sidechain).toBe(false);
    expect(await sessionEventFiles(id)).toEqual(local);
    expect(await shadowedFiles(id)).toEqual(jsonlOnly(mirror));
    expect(await rows(`SELECT count(*) AS n FROM sessions WHERE id = '${id}'`)).toEqual([{ n: 1 }]);
  });

  it('drops a Codex child rollout re-keyed under the losing root thread', async () => {
    const parentId = 'shadow-codex-parent';
    const local = writeAgentSession('codex', box.localRoots.codex, { sessionId: parentId });
    await reindex();
    const pair = writeCodexSubagentPair(mirrorRoot(box.mirrorDir, M1, 'codex'), {
      parentId,
      childId: 'shadow-codex-child',
    });
    await reindex();
    expect(await sessionEventFiles(parentId)).toEqual([local]);
    expect(await shadowedFiles(parentId)).toEqual([pair.parent, pair.child].sort());
    expect((await view(parentId)).row.has_sidechain).toBe(false);
  });
});

describe('removal while the shadowed copy cannot be discovered', () => {
  it('restores the mirror copy on the next pass', async () => {
    const id = 'shadow-restore-failed';
    const local = writeClaudeSession(claudeRoot(null), id, { title: 'Local title', subagent: true });
    const mirror = writeClaudeSession(claudeRoot(M1), id, { title: 'Mirror title', subagent: true, extra: true });
    await reindex();
    expect((await view(id)).row.machine_id).toBe(localMachine().id);

    await withThrowingDiscover('claude-code', (p) => p.startsWith(MIRROR_DIR), async () => {
      for (const p of local) rmSync(p);
      await reindex();
      expect(await rows(`SELECT id FROM sessions WHERE id = '${id}'`)).toEqual([]);
      const marked = await rows(
        `SELECT DISTINCT mtime_ms FROM files WHERE path IN (${jsonlOnly(mirror).map((p) => `'${p}'`).join(', ')})`,
      );
      expect(marked).toEqual([{ mtime_ms: -1 }]);
    });

    await reindex();
    const { row } = await view(id);
    expect(row.machine_id).toBe(M1);
    expect(row.title).toBe('Mirror title');
    expect(await sessionEventFiles(id)).toEqual(jsonlOnly(mirror));
    expect(await shadowedFiles(id)).toEqual([]);
  });
});

describe('a winning file reloaded without the session', () => {
  it('restores the shadowed copy within two passes', async () => {
    const id = 'shadow-rekeyed-old';
    const next = 'shadow-rekeyed-new';
    const [local] = writeClaudeSession(claudeRoot(null), id, { title: 'Local title' });
    const mirror = writeClaudeSession(claudeRoot(M1), id, { title: 'Mirror title', subagent: true });
    await reindex();
    expect(await shadowedFiles(id)).toEqual(jsonlOnly(mirror));

    writeFileSync(local!, readFileSync(local!, 'utf8').replaceAll(id, next));
    await reindex();
    await reindex();
    const { row } = await view(id);
    expect(row.machine_id).toBe(M1);
    expect(row.title).toBe('Mirror title');
    expect(await sessionEventFiles(id)).toEqual(jsonlOnly(mirror));
    expect(await shadowedFiles(id)).toEqual([]);
    expect((await view(next)).row.machine_id).toBe(localMachine().id);
  });
});

describe('two remote copies', () => {
  it.each([
    ['higher id first', 'shadow-remote-hl', [M_HIGH, M_LOW]],
    ['lower id first', 'shadow-remote-lh', [M_LOW, M_HIGH]],
  ])('keep the lower machine id (%s)', async (_label, id, order) => {
    for (const machine of order) {
      writeClaudeSession(claudeRoot(machine), id, { title: `title ${machine}`, subagent: true });
      await reindex();
    }
    const { row } = await view(id);
    expect(row.machine_id).toBe(M_LOW);
    expect(row.title).toBe(`title ${M_LOW}`);
    const files = await sessionEventFiles(id);
    expect(files.length).toBe(2);
    for (const f of files) expect(f.startsWith(join(MIRROR_DIR, M_LOW))).toBe(true);
    for (const f of await shadowedFiles(id)) expect(f.startsWith(join(MIRROR_DIR, M_HIGH))).toBe(true);
  });
});
