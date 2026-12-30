import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { chromium, type Browser, type Page } from 'playwright';
import { jsonl } from '../../../server/test/helpers.js';

const SESSION = 'finder-scroll';
const LONG_SESSION = 'finder-long';
const SYSTEM_SESSION = 'finder-system';

const stamp = (i: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, i)).toISOString();
const lines = (count: number) => Array.from({ length: count }, (_, i) => `- filler line ${i}`).join('\n');
const linesWith = (count: number, at: Record<number, string>) =>
  Array.from({ length: count }, (_, i) => at[i] ?? `filler line ${i}`).join('\n');

// Off-screen turns count as 280px, so real heights far from that, both ways, move everything below them.
const fillerText = (i: number) => (i % 5 === 0 ? lines(70) : `short filler ${i}`);

const usage = { input_tokens: 1, output_tokens: 1 };
const calls = (id: string, name: string, input: object) => ({
  message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id, name, input }], usage },
});
const answers = (id: string, content: string) => ({
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
});

const summary = (content: string) => ({ message: { role: 'user', content }, isCompactSummary: true });
const notification = (result: string) =>
  `<task-notification>\n<status>completed</status>\n<result>\n${result}\n</result>\n</task-notification>`;
const codexContext = (instructions: string) =>
  `# AGENTS.md instructions for /tmp/finder\n\n<INSTRUCTIONS>\n${instructions}\n</INSTRUCTIONS>`;

type TurnContent = string | { message: object; isCompactSummary?: boolean };

function turn(sessionId: string, prefix: string, i: number, content: TurnContent, extra: object = {}) {
  const role = i % 2 === 0 ? 'user' : 'assistant';
  const message =
    typeof content !== 'string'
      ? content.message
      : role === 'user'
        ? { role, content }
        : { role, model: 'claude-opus-4-8', content: [{ type: 'text', text: content }], usage };
  return {
    type: role,
    sessionId,
    cwd: '/tmp/finder',
    isSidechain: false,
    uuid: `${sessionId}-${prefix}${i}`,
    parentUuid: i === 0 ? null : `${sessionId}-${prefix}${i - 1}`,
    timestamp: stamp(i),
    ...(typeof content === 'string' ? {} : content),
    message,
    ...extra,
  };
}

interface SessionFixture {
  id: string;
  turns: number;
  /** The odd turn that spawns the subagent run. */
  spawnTurn: number;
  main: Record<number, TurnContent>;
  run: Record<number, TurnContent>;
}

const fixtures: SessionFixture[] = [
  {
    id: SESSION,
    turns: 400,
    spawnTurn: 221,
    main: {
      31: 'zebrafish A',
      32: 'zebrafish B',
      180: 'zebrafish C',
      391: 'zebrafish D',
      150: 'quokka before',
      300: 'quokka after',
      211: linesWith(200, { 4: 'axolotl top', 100: 'axolotl middle', 195: 'axolotl bottom' }),
      351: calls('build', 'Bash', { command: 'make build' }),
      352: answers('build', `narwhal start${' - filler'.repeat(500)} - narwhal end${' - filler'.repeat(50)}`),
    },
    run: { 3: 'quokka early', 55: 'quokka late' },
  },
  { id: LONG_SESSION, turns: 1200, spawnTurn: 901, main: {}, run: { 3: 'quokka early', 55: 'quokka late' } },
  {
    id: SYSTEM_SESSION,
    turns: 60,
    spawnTurn: 41,
    main: {
      8: summary(linesWith(120, { 90: 'capybara summary' })),
      21: 'capybara reply',
      30: notification('capybara notification'),
      // The last match of 14 and of 36 is past the 50,000 characters that ClampedText shows at first.
      14: summary(linesWith(4000, { 3: 'manatee top', 3900: 'manatee bottom' })),
      36: codexContext(linesWith(4000, { 3: 'ocelot top', 3900: 'ocelot bottom' })),
      50: [
        '<command-name>/platypus</command-name>',
        '<command-message>platypus is running</command-message>',
        '<command-args>--all platypus args</command-args>',
      ].join('\n'),
    },
    run: {
      6: summary(linesWith(120, { 90: 'pangolin summary' })),
      // The match is in the second block of its turn.
      32: {
        message: {
          role: 'user',
          content: [
            { type: 'text', text: notification('no match here') },
            { type: 'text', text: 'pangolin notification' },
          ],
        },
      },
    },
  },
];

function writeFixture(projectsDir: string, { id, turns, spawnTurn, main, run }: SessionFixture): void {
  const project = join(projectsDir, 'finder');
  const subagents = join(project, id, 'subagents');
  mkdirSync(subagents, { recursive: true });

  const contents: Record<number, TurnContent> = {
    ...main,
    [spawnTurn]: calls(`${id}-spawn`, 'Agent', { description: 'Look around', subagent_type: 'Explore', prompt: 'look' }),
    [spawnTurn + 1]: answers(`${id}-spawn`, 'done'),
  };
  writeFileSync(
    join(project, `${id}.jsonl`),
    jsonl(Array.from({ length: turns }, (_, i) => turn(id, 'm', i, contents[i] ?? fillerText(i)))),
  );
  const extra = { isSidechain: true, agentId: `${id}-run` };
  writeFileSync(
    join(subagents, `agent-${id}-run.jsonl`),
    jsonl(Array.from({ length: 60 }, (_, i) => turn(id, 'r', i, i === 0 ? 'look' : (run[i] ?? fillerText(i)), extra))),
  );
  writeFileSync(
    join(subagents, `agent-${id}-run.meta.json`),
    JSON.stringify({ agentType: 'Explore', description: 'Look around', toolUseId: `${id}-spawn` }),
  );
}

let app: FastifyInstance | undefined;
let browser: Browser | undefined;
let closeConnection: (() => Promise<void>) | undefined;
let page: Page;
let origin: string;

beforeAll(async () => {
  for (const fixture of fixtures) writeFixture(process.env.CLAUDE_PROJECTS_DIR!, fixture);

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

afterEach(() => page?.close());

afterAll(async () => {
  await browser?.close();
  await app?.close();
  await closeConnection?.();
});

async function open(path: string): Promise<void> {
  page = await browser!.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15_000);
  await page.goto(origin + path);
}

async function find(query: string, count: number, session = SESSION): Promise<void> {
  await open(`/sessions/${session}`);
  await page.getByPlaceholder('Find in session').fill(query);
  await atMatch(1, count);
}

const atMatch = (position: number, count: number) =>
  page.getByText(`${position}/${count}`, { exact: true }).waitFor();

async function step(button: 'Next match' | 'Previous match', position: number, count: number): Promise<void> {
  await page.getByRole('button', { name: button }).click();
  await atMatch(position, count);
}

interface Place {
  text: string;
  /** Distance of the match's middle from the scroller's middle; positive is below it. */
  fromCentre: number;
  /** Within every box around it that clips or scrolls sideways. */
  inViewSideways: boolean;
}

/** Where the active match is once every turn is on the page and nothing has moved for half a second. */
async function settledPlace(): Promise<Place | null> {
  await page.getByText(/^Rendering \d+ more turns/).waitFor({ state: 'detached' });
  return page.evaluate(
    () =>
      new Promise<Place | null>((resolve) => {
        const scroller = document.querySelector('main.tv-main')!;
        const started = performance.now();
        let last = '';
        let since = started;
        const look = () => {
          const highlight = CSS.highlights.get('cs-find-active') as unknown as Set<Range> | undefined;
          const range = highlight && [...highlight][0];
          const now = performance.now();
          const rect = range?.getBoundingClientRect();
          const state = `${rect?.left} ${rect?.top} ${scroller.scrollTop} ${scroller.scrollHeight}`;
          if (!rect || state !== last) {
            last = state;
            since = now;
          } else if (now - since > 500) {
            const box = scroller.getBoundingClientRect();
            const data = (range!.startContainer as Text).data;
            let inViewSideways = true;
            for (let el = range!.startContainer.parentElement; el; el = el.parentElement) {
              if (getComputedStyle(el).overflowX === 'visible') continue;
              const view = el.getBoundingClientRect();
              if (rect.left < view.left || rect.right > view.right) inViewSideways = false;
            }
            resolve({
              text: data.slice(range!.startOffset).split(/\n| - /)[0]!,
              fromCentre: Math.round((rect.top + rect.bottom) / 2 - (box.top + box.bottom) / 2),
              inViewSideways,
            });
            return;
          }
          if (now - started > 10_000) resolve(null);
          else requestAnimationFrame(look);
        };
        look();
      }),
  );
}

async function expectCentred(text: string): Promise<void> {
  const place = await settledPlace();
  expect.soft(place?.text).toBe(text);
  expect.soft(place?.inViewSideways, `"${text}" is in view sideways`).toBe(true);
  expect.soft(Math.abs(place?.fromCentre ?? Infinity), `distance of "${text}" from the centre`).toBeLessThan(40);
}

it('centres each match of a long session, however far the step', async () => {
  await find('zebrafish', 4);
  await expectCentred('zebrafish A');
  await step('Next match', 2, 4);
  await expectCentred('zebrafish B');
  await step('Next match', 3, 4);
  await expectCentred('zebrafish C');
  await step('Next match', 4, 4);
  await expectCentred('zebrafish D');
  await step('Next match', 1, 4);
  await expectCentred('zebrafish A');
  await step('Previous match', 4, 4);
  await expectCentred('zebrafish D');
  await step('Previous match', 3, 4);
  await expectCentred('zebrafish C');
});

it('centres a match inside a collapsed subagent run', async () => {
  await find('quokka', 4);
  await expectCentred('quokka before');
  await step('Next match', 2, 4);
  await expectCentred('quokka early');
  await step('Next match', 3, 4);
  await expectCentred('quokka late');
  await step('Next match', 4, 4);
  await expectCentred('quokka after');
  await step('Previous match', 3, 4);
  await expectCentred('quokka late');
});

it('centres each match of a message taller than the screen', async () => {
  await find('axolotl', 3);
  await expectCentred('axolotl top');
  await step('Next match', 2, 3);
  await expectCentred('axolotl middle');
  await step('Next match', 3, 3);
  await expectCentred('axolotl bottom');
});

it('centres a match far along a line that does not wrap', async () => {
  await find('narwhal', 2);
  await expectCentred('narwhal start');
  await step('Next match', 2, 2);
  await expectCentred('narwhal end');
  await step('Previous match', 1, 2);
  await expectCentred('narwhal start');
});

const openTurns = (label: string) => page.getByRole('button', { name: label, expanded: true }).count();

it('opens a collapsed system turn for its match and closes it once the search moves on', async () => {
  await find('capybara', 3, SYSTEM_SESSION);
  await expectCentred('capybara summary');
  expect.soft(await openTurns('Compaction summary')).toBe(1);
  await step('Next match', 2, 3);
  await expectCentred('capybara reply');
  expect.soft(await openTurns('Compaction summary')).toBe(0);
  await step('Next match', 3, 3);
  await expectCentred('capybara notification');
  expect.soft(await openTurns('Task notification')).toBe(1);
  await step('Next match', 1, 3);
  await expectCentred('capybara summary');
  expect.soft(await openTurns('Task notification')).toBe(0);
});

it('opens a collapsed system turn inside a subagent run', async () => {
  await find('pangolin', 2, SYSTEM_SESSION);
  await expectCentred('pangolin summary');
  await step('Next match', 2, 2);
  await expectCentred('pangolin notification');
});

it('centres a match past the cut of a long compaction summary', async () => {
  await find('manatee', 2, SYSTEM_SESSION);
  await expectCentred('manatee top');
  await step('Next match', 2, 2);
  await expectCentred('manatee bottom');
});

it('centres a match past the cut of a long Codex session context', async () => {
  await find('ocelot', 2, SYSTEM_SESSION);
  await expectCentred('ocelot top');
  await step('Next match', 2, 2);
  await expectCentred('ocelot bottom');
});

it('centres each match of a command turn, also in the parts its compact view leaves out', async () => {
  await find('platypus', 3, SYSTEM_SESSION);
  await expectCentred('platypus</command-name>');
  await step('Next match', 2, 3);
  await expectCentred('platypus is running</command-message>');
  await step('Next match', 3, 3);
  await expectCentred('platypus args</command-args>');
});

it('centres a match in a subagent run while the session still adds its turns', async () => {
  await open(`/sessions/${LONG_SESSION}?find=quokka`);
  // A click from inside the page leaves no time for more turns to be added first.
  const turnsWereMissing = await page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const look = () => {
          const count = document.querySelector('.tv-finder__count')?.textContent;
          if (!count?.startsWith('1/2') || !CSS.highlights.has('cs-find-active')) {
            requestAnimationFrame(look);
            return;
          }
          const missing = /Rendering \d+ more turns/.test(document.querySelector('main')!.textContent!);
          document.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!.click();
          resolve(missing);
        };
        look();
      }),
  );
  expect(turnsWereMissing, 'the step came before every turn was on the page').toBe(true);
  await expectCentred('quokka late');
});

it('does not lose a step taken the moment the counter shows', async () => {
  await open(`/sessions/${SESSION}?find=zebrafish`);
  // An observer runs before the effects that React defers, as a click that was already waiting can.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          if (!document.querySelector('.tv-finder__count')?.textContent?.startsWith('1/4')) return;
          observer.disconnect();
          document.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!.click();
          resolve();
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      }),
  );
  await expectCentred('zebrafish B');
});

it('leaves the reader where they scroll to right after a step', async () => {
  await find('zebrafish', 4);
  await expectCentred('zebrafish A');
  await page.mouse.move(640, 600);
  await page.getByPlaceholder('Find in session').press('Shift+Enter');
  await atMatch(4, 4);
  await page.mouse.wheel(0, -600);
  const place = await settledPlace();
  expect(place?.text).toBe('zebrafish D');
  expect(place?.fromCentre, 'the match moved down by what the reader scrolled up').toBeGreaterThan(500);
});
