import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { KeptResponse, SessionMeta } from '@claudescope/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { chromium, type Browser, type Page } from 'playwright';
import { jsonl } from '../../../server/test/helpers.js';

const SESSIONS = ['kept-one', 'kept-two', 'present'];
const pathOf = (id: string): string => join(process.env.CLAUDE_PROJECTS_DIR!, 'kept', `${id}.jsonl`);

let app: FastifyInstance | undefined;
let browser: Browser | undefined;
let closeConnection: (() => Promise<void>) | undefined;
let pass: () => Promise<void>;
let origin: string;
let page: Page;

const listed = async (): Promise<SessionMeta[]> => (await app!.inject('/api/sessions')).json();
const ids = async (): Promise<string[]> => (await listed()).map((s) => s.id).sort();

beforeAll(async () => {
  process.env.CLAUDESCOPE_KEEP_DELETED_SESSIONS = '1';
  const { WEB_DIST_DIR } = await import('../../../server/src/config.js');
  const { registerRoutes } = await import('../../../server/src/routes/index.js');
  const index = await import('../../../server/src/data/indexing/index.js');
  ({ closeConnection } = await import('../../../server/src/db/duckdb.js'));
  pass = async () => {
    do await index.reindex();
    while (index.hasKeptWork());
  };

  app = Fastify();
  await registerRoutes(app);
  await app.register(fastifyStatic, { root: WEB_DIST_DIR });
  app.setNotFoundHandler((_req, reply) => reply.sendFile('index.html'));
  await app.listen({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});
beforeEach(async () => {
  await page?.close();
  mkdirSync(join(process.env.CLAUDE_PROJECTS_DIR!, 'kept'), { recursive: true });
  for (const id of SESSIONS) {
    const row = { type: 'user', sessionId: id, cwd: '/tmp/kept', isSidechain: false, uuid: id, parentUuid: null, timestamp: '2026-01-01T10:00:00.000Z', message: { role: 'user', content: `prompt of ${id}` } };
    writeFileSync(pathOf(id), jsonl([row]));
  }
  await pass();
  for (const id of ['kept-one', 'kept-two']) rmSync(pathOf(id));
  await pass();
  page = await browser!.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(15_000);
});
afterAll(async () => {
  await browser?.close();
  await app?.close();
  await closeConnection?.();
});

const badges = () => page.locator('.tv-chip--kept');

it('marks the kept sessions in the list and on their page, and deletes one there after a confirmation', async () => {
  const project = (await listed())[0]!.projectId;
  await page.goto(`${origin}/projects/${project}`);
  await page.getByText('prompt of present').first().waitFor();
  expect(await badges().count()).toBe(2);

  await page.goto(`${origin}/sessions/present`);
  await page.getByText('prompt of present').first().waitFor();
  expect(await badges().count()).toBe(0);
  expect(await page.getByRole('button', { name: 'Delete', exact: true }).count()).toBe(0);

  await page.goto(`${origin}/sessions/kept-one`);
  await badges().waitFor();
  const open = page.getByRole('button', { name: 'Delete', exact: true });
  await open.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  expect(await ids()).toEqual(SESSIONS);
  await open.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete session' }).click();
  await page.waitForURL(`${origin}/projects/${project}`);
  expect(await ids()).toEqual(['kept-two', 'present']);
});

it('shows in Settings what kept sessions use, and deletes all of them only after a confirmation', async () => {
  await page.goto(`${origin}/settings`);
  const section = page.locator('#kept');
  await section.getByText(/^2 kept sessions · \d+ B used$/).waitFor();
  const open = section.getByRole('button', { name: 'Delete all kept sessions' });
  await open.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  expect(await ids()).toEqual(SESSIONS);
  await open.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete all' }).click();
  await section.getByText('0 kept sessions · 0 B used').waitFor();
  expect(await open.count()).toBe(0);
  expect(await ids()).toEqual(['present']);
});

it('says in Settings which agents cannot be kept, and why', async () => {
  const answer: KeptResponse = {
    enabled: true, sessions: 0, usedBytes: 0, waiting: 4,
    failures: [{ connectorId: 'codex', reason: 'EXDEV' }, { connectorId: 'pi', reason: 'ENOTSUP' }, { connectorId: 'claude-code', reason: 'EACCES', files: 2 }],
  };
  await page.route('**/api/kept', (route) => route.fulfill({ json: answer }));
  await page.goto(`${origin}/settings`);
  const section = page.locator('#kept');
  await section.getByText(/4 transcripts still to link/).waitFor();
  const hints = await section.locator('.tv-settings__hint--warn').allTextContents();
  const of = (reason: RegExp): string[] => hints.filter((h) => reason.test(h));
  expect(of(/Codex.*another disk/)).toHaveLength(1);
  expect(of(/ENOTSUP/)).toHaveLength(1);
  expect(of(/Claude.*2 transcripts.*EACCES/)).toHaveLength(1);
});
