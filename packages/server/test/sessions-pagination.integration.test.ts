import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SessionSort } from '@claudescope/shared';
import { SESSIONS_TOTAL_HEADER } from '@claudescope/shared';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-paging-'));
const projectsDir = join(work, 'projects');

process.env.CLAUDE_PROJECTS_DIR = projectsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const CWD = '/tmp/pagingProj';
const TIED_COUNT = 48;
const TOTAL = TIED_COUNT + 4;

interface Fixture {
  id: string;
  title: string;
  branch?: string;
  model: string;
  startedAt: string;
  usage?: { input_tokens: number; output_tokens: number };
  turns: number;
  secondsPerRow?: number;
}

function writeSession(f: Fixture): void {
  const base: Record<string, unknown> = { sessionId: f.id, cwd: CWD, version: '2.1.0' };
  if (f.branch !== undefined) base.gitBranch = f.branch;
  const start = Date.parse(f.startedAt);
  const at = (n: number): string => new Date(start + n * (f.secondsPerRow ?? 5) * 1000).toISOString();

  const rows: unknown[] = [{ type: 'ai-title', sessionId: f.id, aiTitle: f.title }];
  for (let t = 0; t < f.turns; t++) {
    rows.push({
      ...base,
      type: 'user',
      uuid: `${f.id}-u${t}`,
      parentUuid: t === 0 ? null : `${f.id}-a${t - 1}`,
      timestamp: at(t * 2),
      isSidechain: false,
      message: { role: 'user', content: `turn ${t}` },
    });
    rows.push({
      ...base,
      type: 'assistant',
      uuid: `${f.id}-a${t}`,
      parentUuid: `${f.id}-u${t}`,
      timestamp: at(t * 2 + 1),
      isSidechain: false,
      message: {
        role: 'assistant',
        model: f.model,
        content: [{ type: 'text', text: 'ok' }],
        ...(f.usage ? { usage: { ...f.usage, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } } : {}),
      },
    });
  }
  writeFileSync(join(projectsDir, 'enc-paging', `${f.id}.jsonl`), jsonl(rows));
}

function writeFixtures(): void {
  mkdirSync(join(projectsDir, 'enc-paging'), { recursive: true });

  for (let i = 0; i < TIED_COUNT; i++) {
    const n = String(i).padStart(2, '0');
    writeSession({
      id: `sess-tied-${n}`,
      title: `Tied session ${n}`,
      branch: 'main',
      model: 'claude-opus-4-8',
      startedAt: '2026-05-01T10:00:00.000Z',
      usage: { input_tokens: 100, output_tokens: 50 },
      turns: 1,
    });
  }

  writeSession({
    id: 'sess-zebra-unique',
    title: 'Distinct alpha',
    branch: 'main',
    model: 'claude-opus-4-8',
    startedAt: '2026-05-02T10:00:00.000Z',
    usage: { input_tokens: 1000, output_tokens: 1200 },
    turns: 2,
  });
  writeSession({
    id: 'sess-distinct-b',
    title: 'Distinct bravo',
    branch: 'feat/paging-probe',
    model: 'claude-sonnet-4-9',
    startedAt: '2026-05-03T10:00:00.000Z',
    usage: { input_tokens: 2000, output_tokens: 800 },
    turns: 3,
  });
  writeSession({
    id: 'sess-distinct-c',
    title: 'Distinct charlie 100%',
    branch: 'main',
    model: 'claude-haiku-9-uniquemodel',
    startedAt: '2026-04-28T10:00:00.000Z',
    usage: { input_tokens: 300, output_tokens: 150 },
    turns: 4,
  });
  writeSession({
    id: 'sess-distinct-d',
    title: 'Distinct delta nullbranch',
    model: 'claude-opus-4-8',
    startedAt: '2026-04-29T10:00:00.000Z',
    turns: 5,
    secondsPerRow: 86_400,
  });
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  writeFixtures();
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/indexing/index.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));
  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ method: 'GET', url });
const ids = (body: unknown): string[] => (body as { id: string }[]).map((s) => s.id);
const total = (res: { headers: Record<string, unknown> }): number =>
  Number(res.headers[SESSIONS_TOTAL_HEADER]);

const SORTS: SessionSort[] = ['recent', 'oldest', 'tokens', 'cost', 'messages', 'context'];

describe('sessions paging is stable under ties', () => {
  it.each(SORTS)('sort=%s: pages of 2 cover the unpaged list exactly once', async (sort) => {
    const unpaged = await get(`/api/sessions?sort=${sort}&limit=500`);
    const all = ids(unpaged.json());
    expect(all).toHaveLength(TOTAL);

    const walked: string[] = [];
    for (let offset = 0; offset < TOTAL + 4; offset += 2) {
      const res = await get(`/api/sessions?sort=${sort}&limit=2&offset=${offset}`);
      expect(res.statusCode).toBe(200);
      expect(total(res)).toBe(TOTAL);
      const page = ids(res.json());
      if (page.length === 0) break;
      walked.push(...page);
    }

    expect(new Set(walked).size).toBe(walked.length);
    expect([...walked].sort()).toEqual([...all].sort());
    expect(walked).toEqual(all);
  });
});

describe('sort order', () => {
  const [B, C, D, TIED, ZEBRA] = ['sess-distinct-b', 'sess-distinct-c', 'sess-distinct-d', 'sess-tied-00', 'sess-zebra-unique'];

  // d ran for days without recorded usage; zebra's model costs more per token than b's.
  it.each<[SessionSort, string[]]>([
    ['recent', [D, B, ZEBRA, TIED, C]],
    ['oldest', [C, D, TIED, ZEBRA, B]],
    ['tokens', [B, ZEBRA, C, TIED, D]],
    ['cost', [ZEBRA, B, C, TIED, D]],
    ['messages', [D, C, B, ZEBRA, TIED]],
    ['context', [B, ZEBRA, C, TIED, D]],
  ])('sort=%s', async (sort, expected) => {
    const all = ids((await get(`/api/sessions?sort=${sort}&limit=500`)).json());
    expect(all.filter((id) => expected.includes(id))).toEqual(expected);
  });

  it('lists the latest activity first by default', async () => {
    expect(ids((await get('/api/sessions?limit=2')).json())).toEqual([D, B]);
  });
});

describe('X-Total-Count and the default page size', () => {
  it('an absent limit returns the default page, not the whole table', async () => {
    const res = await get('/api/sessions');
    expect(res.statusCode).toBe(200);
    expect(ids(res.json())).toHaveLength(50);
    expect(total(res)).toBe(TOTAL);
  });

  it('reports the filtered count when q or agent narrows', async () => {
    const filtered = await get('/api/sessions?q=nullbranch');
    expect(total(filtered)).toBe(1);
    const none = await get('/api/sessions?agent=codex');
    expect(ids(none.json())).toEqual([]);
    expect(total(none)).toBe(0);
    const all = await get('/api/sessions?agent=claude-code&limit=500');
    expect(total(all)).toBe(TOTAL);
  });
});

describe('q matches title, branch, id, or model', () => {
  it('finds a session by its git branch', async () => {
    const res = await get('/api/sessions?q=paging-probe');
    expect(ids(res.json())).toEqual(['sess-distinct-b']);
    expect(total(res)).toBe(1);
  });

  it('finds a session by a substring of its id', async () => {
    const res = await get('/api/sessions?q=zebra');
    expect(ids(res.json())).toEqual(['sess-zebra-unique']);
  });

  it('finds a session by model name, whatever the case', async () => {
    const res = await get('/api/sessions?q=UniqueModel');
    expect(ids(res.json())).toEqual(['sess-distinct-c']);
  });

  it('a NULL branch does not hide a title match', async () => {
    const res = await get('/api/sessions?q=nullbranch');
    expect(ids(res.json())).toEqual(['sess-distinct-d']);
  });

  it('takes LIKE wildcards and the escape character literally', async () => {
    const found = async (q: string) => ids((await get(`/api/sessions?q=${encodeURIComponent(q)}`)).json());
    expect(await found('%')).toEqual(['sess-distinct-c']);
    expect(await found('_')).toEqual([]);
    expect(await found('\\')).toEqual([]);
  });

  it('no match returns an empty page and a zero total', async () => {
    const res = await get('/api/sessions?q=no-such-token-anywhere');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    expect(total(res)).toBe(0);
  });
});

describe('malformed paging params clamp instead of erroring', () => {
  it('a bogus limit falls back to the default page', async () => {
    const res = await get('/api/sessions?limit=abc');
    expect(res.statusCode).toBe(200);
    expect(ids(res.json())).toHaveLength(50);
    expect(total(res)).toBe(TOTAL);
  });

  it('limit=0 clamps to the minimum page rather than returning everything', async () => {
    const res = await get('/api/sessions?limit=0');
    expect(res.statusCode).toBe(200);
    expect(ids(res.json())).toHaveLength(1);
  });

  it.each(['-1', 'abc'])('offset=%s is treated as the first page', async (bad) => {
    const res = await get(`/api/sessions?limit=3&offset=${bad}`);
    expect(res.statusCode).toBe(200);
    const first = await get('/api/sessions?limit=3');
    expect(ids(res.json())).toEqual(ids(first.json()));
  });
});
