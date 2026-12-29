import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { SessionDetailResponse } from '@claudescope/shared';
import { jsonl, ts } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-images-'));
const projectDir = join(work, 'projects', 'enc-projI');
const piDir = join(work, 'pi');
const codexDir = join(work, 'codex');

process.env.CLAUDE_PROJECTS_DIR = join(work, 'projects');
process.env.PI_SESSIONS_DIR = piDir;
process.env.CODEX_SESSIONS_DIR = codexDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const SERVED = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const ODD_ID = `o'brien/50% "x"?#é`;

// Bytes that are not valid UTF-8, different for every name.
const dataOf = (name: string): string => Buffer.concat([Buffer.from([0x89, 0xff, 0x00]), Buffer.from(name)]).toString('base64');
const image = (name: string, media_type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type, data: dataOf(name) } });
const text = (value: string) => ({ type: 'text', text: value });

let clock = 0;
const row = (sessionId: string, type: 'user' | 'assistant', uuid: string, content: unknown, isSidechain = false) => ({
  sessionId, cwd: '/tmp/projI', version: '2.1.0', type, uuid, parentUuid: null, isSidechain, timestamp: ts(clock++ % 60),
  message: { role: type, content, ...(type === 'assistant' ? { model: 'claude-opus-4-8', id: `m-${uuid}` } : {}) },
});
const call = (id: string, name = 'Read', input: unknown = {}) => ({ type: 'tool_use', id, name, input });
const result = (id: string, content: unknown) => ({ type: 'tool_result', tool_use_id: id, content });

function write(name: string, rows: unknown[], mtime?: number): void {
  const file = join(projectDir, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, jsonl(rows));
  if (mtime) utimesSync(file, mtime, mtime);
}

function writeClaudeSessions(): void {
  write('rich.jsonl', [
    row('rich', 'user', 'r-u1', [text('look'), image('pasted', 'image/jpeg'), image('pasted-svg', 'image/svg+xml')]),
    row('rich', 'assistant', 'r-a1', [text('reading'), call('t1'), call('t-agent', 'Agent', { description: 'Look closer', prompt: 'look closer' })]),
    row('rich', 'user', 'r-u2', [
      result('t1', [
        text('a long caption'),
        image('shot', 'image/png'),
        image('drawing', 'image/svg+xml'),
        image('anim', 'image/gif'),
        { type: 'image', source: { type: 'url', url: 'https://example.com/remote.png' } },
      ]),
      result('t-agent', 'done'),
    ]),
    row('rich', 'assistant', 'r-a2', [text('that was it')]),
  ]);
  write('rich/subagents/agent-aaaa.jsonl', [
    row('rich', 'user', 's-u1', 'look closer', true),
    row('rich', 'assistant', 's-a1', [call('t-sub')], true),
    row('rich', 'user', 's-u2', [result('t-sub', [image('from subagent', 'image/webp')])], true),
  ]);

  write('odd.jsonl', [row(ODD_ID, 'user', `u'1/50% "x"?#é`, [image('odd')])]);

  write('split-1.jsonl', [row('split', 'assistant', 'p-a1', [text('calling'), call('t-split')])]);
  write('split-2.jsonl', [row('split', 'user', 'p-u1', [result('t-split', [image('split')])])]);

  write('copied-1.jsonl', [row('copied', 'user', 'c-u1', [text('see'), image('copied')])], 1_700_000_000);
  write('copied-2.jsonl', [row('copied', 'user', 'c-u1', [text('see')])], 1_700_000_900);

  const calledAndSeen = (id: string, name: string, sidechain = false) => [
    row(id, 'assistant', 'same-uuid', [call('t-same')], sidechain),
    row(id, 'user', `${name}-u`, [result('t-same', [image(name)])], sidechain),
  ];
  write('two-mains-1.jsonl', calledAndSeen('two-mains', 'older path'), 1_700_000_900);
  write('two-mains-2.jsonl', calledAndSeen('two-mains', 'later path'), 1_700_000_000);
  write('main-and-sub.jsonl', calledAndSeen('main-and-sub', 'main'), 1_700_000_000);
  write('main-and-sub/subagents/agent-bbbb.jsonl', calledAndSeen('main-and-sub', 'subagent', true), 1_700_000_900);

  for (const id of ['fork-a', 'fork-b']) write(`${id}.jsonl`, [row(id, 'user', 'shared-uuid', [image(id)])]);

  write('edited.jsonl', [
    row('edited', 'assistant', 'e-a1', [call('t-shot'), call('t-edit', 'Edit', { file_path: '/tmp/projI/a.ts', old_string: 'one\ntwo', new_string: 'one\nTWO\nthree' })]),
    { ...row('edited', 'user', 'e-u1', [result('t-shot', [image('before the edit')]), result('t-edit', 'ok')]), toolUseResult: { file: { base64: dataOf('before the edit') } } },
  ]);

  write('growing.jsonl', [row('growing', 'user', 'g-u1', [image('indexed')])]);
}

function writePiSession(): void {
  const base = join(piDir, '--tmp-pi--', '2026-01-01T10-00-00-000Z_parent');
  const message = (s: number, m: unknown) => ({ type: 'message', id: `m${s}`, timestamp: ts(s), message: m });
  const session = (id: string) => ({ type: 'session', version: 3, id, timestamp: ts(0), cwd: '/tmp/pi' });
  const picture = (name: string) => ({ type: 'image', data: dataOf(name), mimeType: 'image/png' });
  const readPicture = (name: string) => [
    message(2, { role: 'assistant', model: 'm', provider: 'p', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/tmp/x.png' } }] }),
    message(3, { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [text('Read image'), picture(name)] }),
  ];
  const child = join(base, 'run-a', 'run-0', 'session.jsonl');
  mkdirSync(dirname(child), { recursive: true });
  writeFileSync(`${base}.jsonl`, jsonl([session('pi-parent'), message(1, { role: 'user', content: [text('see'), picture('pi pasted')] }), ...readPicture('pi parent')]));
  writeFileSync(child, jsonl([session('pi-child'), ...readPicture('pi child')]));
}

function writeCodexSession(): void {
  const dir = join(codexDir, '2026', '01', '01');
  mkdirSync(dir, { recursive: true });
  const picture = (name: string, type: string) => ({ type: 'input_image', image_url: `data:${type};base64,${dataOf(name)}` });
  writeFileSync(
    join(dir, 'rollout-2026-01-01T10-00-00-codex-img.jsonl'),
    jsonl([
      { type: 'session_meta', timestamp: ts(0), payload: { id: 'codex-img', cwd: '/tmp/codex', cli_version: '0.122.0', model_provider: 'openai' } },
      { type: 'response_item', timestamp: ts(1), payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'compare' }, picture('codex png', 'image/png'), picture('codex svg', 'image/svg+xml'), picture('codex jpeg', 'image/jpeg'),
        { type: 'input_image', image_url: 'https://example.com/remote.png' },
      ] } },
    ]),
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  writeClaudeSessions();
  writePiSession();
  writeCodexSession();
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

async function detail(id: string, query: Record<string, string>): Promise<SessionDetailResponse> {
  const res = await get(`/api/sessions/${encodeURIComponent(id)}?${new URLSearchParams(query)}`);
  expect(res.statusCode).toBe(200);
  return res.json();
}

type Source = { type: string; media_type?: string; data?: string; url?: string };

function imageSources(value: unknown): Source[] {
  if (value === null || typeof value !== 'object') return [];
  const { type, source } = value as { type?: string; source?: Source };
  return type === 'image' && source ? [source] : Object.values(value).flatMap(imageSources);
}

const linksIn = (body: SessionDetailResponse): string[] =>
  imageSources(body).flatMap((s) => (s.type === 'url' && s.url!.startsWith('/api/') ? [s.url!] : []));

// Puts what each URL serves back in place, which has to give the response without `images=url`.
async function expectSameWithLinks(id: string, query: Record<string, string> = {}): Promise<{ links: string[]; served: string[] }> {
  const inline = await detail(id, query);
  const linked = await detail(id, { ...query, images: 'url' });
  const links = linksIn(linked);
  expect(imageSources(linked).filter((s) => SERVED.includes(s.media_type ?? ''))).toEqual([]);

  const served: string[] = [];
  for (const source of imageSources(linked)) {
    if (source.type !== 'url' || !links.includes(source.url!)) continue;
    const res = await get(source.url!);
    expect([source.url, res.statusCode]).toEqual([source.url, 200]);
    delete source.url;
    Object.assign(source, { type: 'base64', media_type: res.headers['content-type'], data: res.rawPayload.toString('base64') });
    served.push(source.data!);
  }
  expect(linked).toEqual(inline);
  return { links, served };
}

describe('GET /api/sessions/:id?images=url', () => {
  it('links every raster image of the main and subagent threads, and changes nothing else', async () => {
    const { served } = await expectSameWithLinks('rich');
    expect(served.sort()).toEqual(['pasted', 'shot', 'anim', 'from subagent'].map(dataOf).sort());
  });

  it('never serves an SVG by URL', async () => {
    const links = linksIn(await detail('rich', { images: 'url' }));
    const siblings = new Set(links.flatMap((url) => [0, 1, 2, 3, 4, 5].map((n) => url.replace(/\d+$/, String(n)))));
    const answers = await Promise.all([...siblings].map(get));
    const types = answers.filter((r) => r.statusCode === 200).map((r) => r.headers['content-type']);
    expect(types.sort()).toEqual(['image/gif', 'image/jpeg', 'image/png', 'image/webp']);
  });

  it.each<Record<string, string>>([
    { offset: '1', limit: '1' },
    { tail: '3' },
    { around: 's-a1', radius: '0' },
    { maxToolChars: '3' },
    { tail: '3', maxToolChars: '3' },
  ])('gives an image the same URL with %o', async (query) => {
    const all = linksIn(await detail('rich', { images: 'url' }));
    const { links } = await expectSameWithLinks('rich', query);
    expect(links.length).toBeGreaterThanOrEqual(3);
    expect(all).toEqual(expect.arrayContaining(links));
  });

  it('works for ids with quotes, slashes, percent signs and non-ASCII characters', async () => {
    expect((await expectSameWithLinks(ODD_ID)).served).toEqual([dataOf('odd')]);
  });

  it('works for a connector that normalizes its files', async () => {
    const { served } = await expectSameWithLinks('pi-parent');
    expect(served.sort()).toEqual(['pi pasted', 'pi parent', 'pi child'].map(dataOf).sort());
  });

  it('links and serves the images that Codex stores as data URLs, and leaves its other URLs alone', async () => {
    const body = await detail('codex-img', { images: 'url' });
    const links = linksIn(body);
    const answers = await Promise.all(links.map(get));
    expect(answers.map((r) => [r.statusCode, r.headers['content-type'], r.rawPayload.toString('base64')])).toEqual([
      [200, 'image/png', dataOf('codex png')],
      [200, 'image/jpeg', dataOf('codex jpeg')],
    ]);
    expect(imageSources(body).map((s) => s.url)).toEqual([
      links[0], `data:image/svg+xml;base64,${dataOf('codex svg')}`, links[1], 'https://example.com/remote.png',
    ]);
  });
});

describe('readers that need no image data', () => {
  it('the indexer, Live and the linked session load none, and the file edits are still found', async () => {
    const { connectorById } = await import('../src/connectors/registry.js');
    const { reindex } = await import('../src/data/indexing/index.js');
    const { getConnection, queryRows } = await import('../src/db/duckdb.js');
    const load = vi.spyOn(connectorById('claude-code'), 'loadSession');
    try {
      const loadedBy = async (read: () => Promise<unknown>): Promise<string> => {
        load.mockClear();
        await read();
        const loaded = load.mock.calls.flatMap(([id], i) => (id === 'edited' ? [load.mock.results[i]!.value] : []));
        expect(loaded).toHaveLength(1);
        return JSON.stringify(await Promise.all(loaded));
      };
      appendFileSync(join(projectDir, 'edited.jsonl'), jsonl([
        row('edited', 'assistant', 'e-a2', [call('t-edit-2', 'Edit', { file_path: '/tmp/projI/b.ts', old_string: 'one', new_string: 'two' })]),
      ]));
      const readers = { indexer: reindex, live: () => get('/api/live/edited'), linked: () => detail('edited', { images: 'url' }) };
      for (const [name, read] of Object.entries(readers)) {
        const loaded = await loadedBy(read);
        expect([name, loaded.includes('t-shot'), loaded.includes(dataOf('before the edit'))]).toEqual([name, true, false]);
      }
    } finally {
      load.mockRestore();
    }
    expect(await queryRows(await getConnection(), "SELECT file_path, additions, deletions FROM file_edits WHERE session_id = 'edited' ORDER BY file_path")).toEqual([
      { file_path: '/tmp/projI/a.ts', additions: 2, deletions: 1 },
      { file_path: '/tmp/projI/b.ts', additions: 1, deletions: 1 },
    ]);
    expect((await expectSameWithLinks('edited')).served).toEqual([dataOf('before the edit')]);
  });
});

describe('images of a session in several files', () => {
  it('finds the result of a tool call that is in another main file', async () => {
    expect((await expectSameWithLinks('split')).served).toEqual([dataOf('split')]);
  });

  it('finds an image when a newer copy of its turn lacks it', async () => {
    expect((await expectSameWithLinks('copied')).served).toEqual([dataOf('copied')]);
  });

  it.each([
    ['two main files', 'two-mains', ['later path', 'later path']],
    ['a main and a subagent file', 'main-and-sub', ['main', 'subagent']],
  ])('serves the image each thread shows when a uuid is in %s with different images', async (_name, id, names) => {
    expect((await expectSameWithLinks(id)).served.sort()).toEqual(names.map(dataOf).sort());
  });

  it('keeps sessions apart that share a turn uuid', async () => {
    for (const id of ['fork-a', 'fork-b', 'fork-a']) {
      expect((await expectSameWithLinks(id)).served).toEqual([dataOf(id)]);
    }
  });

  it('serves an image appended after the last index pass, also right after another image', async () => {
    expect((await expectSameWithLinks('growing')).served).toEqual([dataOf('indexed')]);
    appendFileSync(join(projectDir, 'growing.jsonl'), jsonl([row('growing', 'user', 'g-u2', [image('appended')])]));
    expect((await expectSameWithLinks('growing')).served).toEqual(['indexed', 'appended'].map(dataOf));
  });
});

describe('GET /api/sessions/:id/images/:uuid/:position', () => {
  it('answers 404 for an unknown session, turn or position, quotes included', async () => {
    const [url] = linksIn(await detail('fork-a', { images: 'url' }));
    const [, , , session, , uuid, position] = url!.split('/');
    expect((await get(url!)).statusCode).toBe(200);
    for (const wrong of ['nope', `x' OR '1'='1`, `'; DROP TABLE files; --`, '"']) {
      const w = encodeURIComponent(wrong);
      for (const path of [`${w}/images/${uuid}/${position}`, `${session}/images/${w}/${position}`, `${session}/images/${uuid}/${w}`]) {
        expect([path, (await get(`/api/sessions/${path}`)).statusCode]).toEqual([path, 404]);
      }
    }
    expect((await get(url!)).statusCode).toBe(200);
  });
});
