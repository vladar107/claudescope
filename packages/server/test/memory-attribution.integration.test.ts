import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { MemorySearchHit } from '@claudescope/shared';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-memory-attr-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const codexHome = dirname(process.env.CODEX_SESSIONS_DIR!);
const junieHome = dirname(process.env.JUNIE_SESSIONS_DIR!);

function sessionEvents(sessionId: string, cwd: string): unknown[] {
  const base = { sessionId, cwd, gitBranch: 'main', version: '2.1.0' };
  return [
    { ...base, type: 'user', uuid: `${sessionId}-u1`, parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', isSidechain: false, message: { role: 'user', content: 'start' } },
    { ...base, type: 'assistant', uuid: `${sessionId}-a1`, parentUuid: `${sessionId}-u1`, timestamp: '2026-01-01T10:00:05.000Z', isSidechain: false, message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'working' }], usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
}

function writeSession(dirName: string, sessionId: string, cwd: string): void {
  const dir = join(projectsDir, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), jsonl(sessionEvents(sessionId, cwd)));
}

function factFile(name: string, originSessionId: string): string {
  return `---\nname: ${name}\ntype: project\noriginSessionId: ${originSessionId}\n---\n\n${name} body.\n`;
}

function writeFixtures(): void {
  writeSession('proj-parent', 'sess-parent', '/tmp/parentRepo');
  writeSession('proj-sub', 'sess-sub', '/tmp/parentRepo/sub');
  const parentMemory = join(projectsDir, '-tmp-parentRepo', 'memory');
  mkdirSync(parentMemory, { recursive: true });
  writeFileSync(join(parentMemory, 'fact-parent.md'), factFile('fact-parent', 'sess-parent'));
  writeFileSync(join(parentMemory, 'fact-sub.md'), factFile('fact-sub', 'sess-sub'));

  writeSession('proj-module-a', 'sess-a1', '/tmp/otherRepo/moduleA');
  writeSession('proj-module-b', 'sess-b1', '/tmp/otherRepo/moduleB');
  const otherMemory = join(projectsDir, '-tmp-otherRepo', 'memory');
  mkdirSync(otherMemory, { recursive: true });
  writeFileSync(join(otherMemory, 'fact-a1.md'), factFile('fact-a1', 'sess-a1'));
  writeFileSync(join(otherMemory, 'fact-a2.md'), factFile('fact-a2', 'sess-a1'));
  writeFileSync(join(otherMemory, 'fact-b1.md'), factFile('fact-b1', 'sess-b1'));

  mkdirSync(join(codexHome, 'memories'), { recursive: true });
  mkdirSync(junieHome, { recursive: true });
  writeFileSync(join(codexHome, 'AGENTS.md'), 'Codex rules.\n');
  writeFileSync(join(codexHome, 'memories', 'MEMORY.md'), 'The body of the handbook.\n');
  writeFileSync(join(codexHome, 'memories', 'memory_summary.md'), 'A digest.\n');
  writeFileSync(join(junieHome, 'AGENTS.md'), 'Junie rules.\n');

  const unresolvedMemory = join(projectsDir, '-tmp-unresolved', 'memory');
  mkdirSync(unresolvedMemory, { recursive: true });
  writeFileSync(join(unresolvedMemory, 'fact-ghost.md'), factFile('fact-ghost', 'sess-does-not-exist'));
}

let collectMemory: typeof import('../src/data/memory/sources.js').collectMemory;
let reindex: typeof import('../src/data/indexing/index.js').reindex;
let closeConnection: () => Promise<void>;
let projectIdFromCwd: typeof import('../src/data/projects/id.js').projectIdFromCwd;
let app: FastifyInstance;

beforeAll(async () => {
  writeFixtures();
  ({ reindex } = await import('../src/data/indexing/index.js'));
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  ({ collectMemory } = await import('../src/data/memory/sources.js'));
  ({ projectIdFromCwd } = await import('../src/data/projects/id.js'));
  await reindex();
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  app = Fastify();
  await registerRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

describe('collectMemory — store-first attribution (issue #116)', () => {
  it('attributes every fact in a dir to the project that owns the dir, not each fact\'s origin session', async () => {
    const items = await collectMemory();
    const parentId = projectIdFromCwd('/tmp/parentRepo');
    const subId = projectIdFromCwd('/tmp/parentRepo/sub');

    const parentTitles = items
      .filter((it) => it.connectorId === 'claude-code' && it.projectId === parentId)
      .map((it) => it.source.title)
      .sort();
    expect(parentTitles).toEqual(['fact-parent', 'fact-sub']);

    const subTitles = items.filter((it) => it.connectorId === 'claude-code' && it.projectId === subId);
    expect(subTitles).toEqual([]);
  });

  it('assigns an unmatched-slug dir to the majority origin project, and drops a dir with no resolvable origin', async () => {
    const items = await collectMemory();
    const moduleAId = projectIdFromCwd('/tmp/otherRepo/moduleA');
    const moduleBId = projectIdFromCwd('/tmp/otherRepo/moduleB');

    const moduleATitles = items
      .filter((it) => it.connectorId === 'claude-code' && it.projectId === moduleAId)
      .map((it) => it.source.title)
      .sort();
    expect(moduleATitles).toEqual(['fact-a1', 'fact-a2', 'fact-b1']);

    const moduleBTitles = items.filter((it) => it.connectorId === 'claude-code' && it.projectId === moduleBId);
    expect(moduleBTitles).toEqual([]);

    const ghostTitles = items.filter((it) => it.source.title === 'fact-ghost');
    expect(ghostTitles).toEqual([]);
  });
});

describe('collectMemory — global files', () => {
  const globals = async (connectorId: string) =>
    (await collectMemory())
      .filter((it) => it.connectorId === connectorId && it.scope === 'global')
      .map(({ source: s }) => [s.title, s.provenance, s.markdown]);

  it('reads the files of Codex and Junie, telling the ones the agent wrote from the ones the user wrote', async () => {
    expect(await globals('codex')).toEqual([
      ['AGENTS.md (global)', 'user-authored', 'Codex rules.\n'],
      ['Codex memory handbook', 'agent-authored', 'The body of the handbook.\n'],
      ['Codex memory summary', 'agent-authored', 'A digest.\n'],
    ]);
    expect(await globals('junie')).toEqual([['AGENTS.md (global)', 'user-authored', 'Junie rules.\n']]);
  });
});

describe('GET /api/projects/:projectId/memory', () => {
  const projectMemory = async (projectId: string) =>
    (await app.inject({ method: 'GET', url: `/api/projects/${encodeURIComponent(projectId)}/memory` })).json();

  it("lists the project's own facts per agent, without the global files", async () => {
    const projectId = projectIdFromCwd('/tmp/parentRepo');
    const body = await projectMemory(projectId);
    expect(body).toMatchObject({ projectId, displayName: 'parentRepo', byAgent: [{ connectorId: 'claude-code', label: 'Claude Code' }] });
    expect(body.byAgent).toHaveLength(1);
    expect(body.byAgent[0].sources.map((s: { title: string }) => s.title).sort()).toEqual(['fact-parent', 'fact-sub']);
  });

  it('answers a project without memory with an empty list', async () => {
    expect(await projectMemory('nope')).toEqual({ projectId: 'nope', byAgent: [] });
  });
});

describe('GET /api/search?scope=memory', () => {
  const search = async (params: Record<string, string>): Promise<MemorySearchHit[]> => {
    const res = await app.inject({ method: 'GET', url: `/api/search?${new URLSearchParams({ scope: 'memory', ...params })}` });
    expect(res.json().sessions).toEqual([]);
    return res.json().memory;
  };

  it('returns only what matches a term, with project fields on a fact and none on a global file', async () => {
    expect(await search({ q: 'parent' })).toEqual([
      {
        connectorId: 'claude-code',
        label: 'Claude Code',
        scope: 'project',
        projectId: projectIdFromCwd('/tmp/parentRepo'),
        projectDisplayName: 'parentRepo',
        title: 'fact-parent',
        category: 'project',
        snippet: 'fact-<mark>parent</mark> body.\n',
        sourcePath: join(projectsDir, '-tmp-parentRepo', 'memory', 'fact-parent.md'),
        originSessionId: 'sess-parent',
      },
    ]);
    expect(await search({ q: 'digest' })).toEqual([
      {
        connectorId: 'codex',
        label: 'Codex',
        scope: 'global',
        title: 'Codex memory summary',
        snippet: 'A <mark>digest</mark>.\n',
        sourcePath: join(codexHome, 'memories', 'memory_summary.md'),
      },
    ]);
  });

  it('lists the entry matching the most terms first', async () => {
    const titles = (await search({ q: 'parent body' })).map((h) => h.title);
    expect(titles[0]).toBe('fact-parent');
    expect(titles.slice(1).sort()).toEqual(['Codex memory handbook', 'fact-a1', 'fact-a2', 'fact-b1', 'fact-sub']);
  });

  it('keeps to one project when asked, leaving out the global files', async () => {
    const hits = await search({ q: 'body', project: projectIdFromCwd('/tmp/parentRepo') });
    expect(hits.map((h) => h.title).sort()).toEqual(['fact-parent', 'fact-sub']);
  });
});
