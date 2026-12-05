/**
 * Mirrored (other-machine) sessions stay out of Live and resume, and a mirror
 * dir never feeds memory, skills, subagent definitions, or extensions: those
 * are read live from the local home dirs only. The second half is a rule test
 * — anything planted under `mirror/` must stay invisible to those routes.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { LiveResponse, SessionDetailResponse } from '@claudescope/shared';
import { mirrorRoot, sandboxEnv, writeAgentSession, writeMirrorMachine } from './mirror-fixture.js';

const box = sandboxEnv();

const M1 = randomUUID();
const claudeHome = join(box.work, 'local', 'claude');

function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const skill = (name: string): string => `---\nname: ${name}\ndescription: ${name} skill\n---\nbody ${name}\n`;
const agentDef = (name: string): string => `---\nname: ${name}\ndescription: ${name} agent\n---\nprompt\n`;
const mcpConfig = (name: string): string => JSON.stringify({ mcpServers: { [name]: { command: 'node', args: ['x.js'] } } });

/** Plant the four home-dir artifacts under `base` (a local claude home or a mirror tree). */
function plantHome(base: string, tag: string): void {
  put(join(base, 'skills', `${tag}skill`, 'SKILL.md'), skill(`${tag}skill`));
  put(join(base, 'agents', `${tag}agent.md`), agentDef(`${tag}agent`));
  put(join(base, '.claude.json'), mcpConfig(`${tag}mcp`));
  put(join(base, 'CLAUDE.md'), `# ${tag} global memory\n`);
  put(join(base, 'projects', '-tmp-mirrorproj', 'memory', 'MEMORY.md'), `- [${tag}fact](${tag}fact.md)\n`);
  put(join(base, 'projects', '-tmp-mirrorproj', 'memory', `${tag}fact.md`), `---\nname: ${tag}fact\ndescription: ${tag}fact\ntype: project\n---\n${tag}fact\n`);
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;
let localSessionPath: string;
let mirrorSessionPath: string;

beforeAll(async () => {
  localSessionPath = writeAgentSession('claude-code', box.localRoots['claude-code'], {
    sessionId: 'local-live',
    cwd: '/tmp/mirrorproj',
  });
  writeMirrorMachine(box.mirrorDir, M1);
  mirrorSessionPath = writeAgentSession('claude-code', mirrorRoot(box.mirrorDir, M1, 'claude-code'), {
    sessionId: 'remote-live',
    cwd: '/tmp/mirrorproj',
  });

  plantHome(claudeHome, 'local');
  // Every shape a careless wiring could pick up: the mirror root's own parent,
  // the machine dir, and the mirror dir itself.
  plantHome(join(box.mirrorDir, M1, 'claude-code'), 'mirrorA');
  plantHome(join(box.mirrorDir, M1), 'mirrorB');
  plantHome(box.mirrorDir, 'mirrorC');
  put(join(box.mirrorDir, M1, 'claude-code', 'projects', '.claude.json'), mcpConfig('mirrorDmcp'));

  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/index.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(box.work, { recursive: true, force: true });
});

const getJson = async <T>(url: string): Promise<T> => (await app.inject({ method: 'GET', url })).json() as T;

describe('Live and resume are local-only', () => {
  it('never lists a mirror session in Live, even with a fresh mtime', async () => {
    // Both files were just written, so both are inside the window by mtime.
    expect(localSessionPath).not.toBe(mirrorSessionPath);
    const live = await getJson<LiveResponse>('/api/live');
    const ids = live.sessions.map((s) => s.meta.id);
    expect(ids).toContain('local-live');
    expect(ids).not.toContain('remote-live');
  });

  it('has no live detail for a remote session', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/live/local-live' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/live/remote-live' })).statusCode).toBe(404);
  });

  it('offers resume for a local session and none for a remote one', async () => {
    const local = await getJson<SessionDetailResponse>('/api/sessions/local-live');
    expect(local.resume?.resumeCommand).toBeTruthy();
    const remote = await getJson<SessionDetailResponse>('/api/sessions/remote-live');
    expect(remote.meta.id).toBe('remote-live');
    expect(remote.resume).toBeUndefined();
  });
});

describe('a mirror dir never feeds memory, skills, subagents, or extensions', () => {
  const plain = async (url: string): Promise<string> => JSON.stringify(await getJson<unknown>(url));

  it('lists the local fixtures (the routes read what they should)', async () => {
    expect(await plain('/api/skills')).toContain('localskill');
    expect(await plain('/api/subagents')).toContain('localagent');
    expect(await plain('/api/extensions')).toContain('localmcp');
    expect(await plain('/api/memory')).toContain('local global memory');
  });

  it.each([
    ['/api/skills', 'skill'],
    ['/api/subagents', 'agent'],
    ['/api/extensions', 'mcp'],
    ['/api/memory', 'global memory'],
  ])('%s ignores everything planted under mirror/', async (url) => {
    const body = await plain(url);
    expect(body).not.toMatch(/mirror[A-D]/);
  });

  it('ignores a mirrored project memory dir', async () => {
    const body = await plain('/api/memory');
    expect(body).not.toContain('mirrorAfact');
    expect(body).not.toContain('mirrorBfact');
  });
});
