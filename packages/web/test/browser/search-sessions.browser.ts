import { afterAll, beforeAll, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { chromium, type Browser } from 'playwright';
import { jsonl } from '../../../server/test/helpers.js';

/** The number of other words in each matching message. The fewer, the better the match. */
const fixtures: Record<string, number[]> = {
  'search-many': [17, 16, 15, 14, 13, 12, 11, 10],
  'search-one': [40],
  'search-two': [2, 1],
};

function writeFixtures(projectsDir: string): void {
  const project = join(projectsDir, 'search');
  mkdirSync(project, { recursive: true });
  for (const [sessionId, messages] of Object.entries(fixtures)) {
    writeFileSync(
      join(project, `${sessionId}.jsonl`),
      jsonl(
        messages.map((words, i) => ({
          type: 'user', sessionId, cwd: '/tmp/search', isSidechain: false, uuid: `${sessionId}-${i}`, parentUuid: null,
          timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, i)).toISOString(),
          message: { role: 'user', content: `zebrafish${' filler'.repeat(words)}` },
        })),
      ),
    );
  }
}

let app: FastifyInstance | undefined;
let browser: Browser | undefined;
let closeConnection: (() => Promise<void>) | undefined;
let origin: string;

beforeAll(async () => {
  writeFixtures(process.env.CLAUDE_PROJECTS_DIR!);

  const { WEB_DIST_DIR } = await import('../../../server/src/config.js');
  const { registerRoutes } = await import('../../../server/src/routes/index.js');
  const { reindex } = await import('../../../server/src/data/indexing/index.js');
  ({ closeConnection } = await import('../../../server/src/db/duckdb.js'));

  app = Fastify();
  await registerRoutes(app);
  await app.register(fastifyStatic, { root: WEB_DIST_DIR });
  app.setNotFoundHandler((_req, reply) => reply.sendFile('index.html'));
  await reindex();
  await app.listen({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await app?.close();
  await closeConnection?.();
});

it('shows one card per session, best first, with its matches and how many there are', async () => {
  const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15_000);
  await page.goto(`${origin}/search?q=zebrafish`);
  await page.getByText('11 matches across 3 sessions', { exact: true }).waitFor();

  const cards = await page.locator('.tv-search__group').evaluateAll((els) =>
    els.map((el) => ({
      count: el.querySelector('.tv-search__group-count')?.textContent,
      matches: [...el.querySelectorAll('.tv-search__match')].map((a) => a.getAttribute('href')),
      buttons: el.querySelectorAll('button').length,
    })),
  );
  const link = (session: string, i: number): string => `/sessions/${session}#${session}-${i}`;
  expect(cards).toEqual([
    { count: '2 matches', matches: [link('search-two', 1), link('search-two', 0)], buttons: 0 },
    { count: '3 of 8 matches', matches: [7, 6, 5].map((i) => link('search-many', i)), buttons: 0 },
    { count: '1 match', matches: [link('search-one', 0)], buttons: 0 },
  ]);
});
