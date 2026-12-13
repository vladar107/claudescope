/**
 * FreeHand connector integration test.
 *
 * Builds the index from synthetic FreeHand session dirs (an isolated temp
 * FREEHAND_SESSIONS_DIR, every other agent empty) and checks the format's hard
 * edges: the journal as the source, one assistant row per `model_call` with
 * reasoning that arrived before it, `input_tokens` that include cached and
 * cache-write tokens, a compaction summary call that is billed but never read
 * as the context, which context edits count as compactions, bash output read
 * from `log/outputs/` with its `$ command` line dropped, exit codes as the
 * tool-error signal, an interrupted partial reply with no `model_call` of its
 * own, the `<context>` preamble kept out of titles and search, a headless run's
 * `task.md`, and a fork whose copied journal neither double-counts usage nor
 * loses the parent's tool output — also on a sync mirror, where the parent's
 * output must come from the mirror, never from a local session of that id.
 * Legacy `apply_patch` calls become canonical file edits only when their
 * result confirms the patch applied, and a fork that copies them counts each
 * edit once although its uuids and call ids carry its own session id.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { FREEHAND_T0, bashCall, modelCall, writeFreehandSession } from './freehand-fixture.js';
import { mirrorRoot, writeMirrorMachine } from './mirror-fixture.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-freehand-'));
const sessionsDir = join(work, 'freehand', 'sessions');

process.env.FREEHAND_SESSIONS_DIR = sessionsDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const MAIN = '20260801-090000-aaaaaa';
const HEADLESS = '20260801-091000-bbbbbb';
const FORK = '20260801-092000-cccccc';
const INTR = '20260801-094000-eeeeee';
const INTR_FORK = '20260801-095000-ffffff';
const PATCH = '20260801-090000-gggggg';
const PATCH_FORK = '20260801-100000-hhhhhh';
const PATCH_CWD = '/tmp/freehandpatch';
const CONTEXT = '<context>\n<environment>\ncwd: /tmp/freehandproj\nctx-preamble-marker\n</environment>\n</context>\n\n';
// 1x1 transparent PNG — stands in for a pasted screenshot.
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const t = (s: number) => FREEHAND_T0 + s;

function writeMainSession(): void {
  const out = (file: string) => ({ sessionsDir, id: MAIN, file });
  const journal = [
    { ts: t(1), turn: 0, kind: 'user', text: `${CONTEXT}find the freehand needle [Image #1]`, images: 1 },
    { ts: t(2), turn: 1, kind: 'reasoning', text: 'let me grep the freehand haystack' },
    modelCall(3, 1, { input_tokens: 1200, cached_tokens: 200, output_tokens: 300 }),
    { ts: t(3.1), turn: 1, kind: 'assistant', text: 'Looking.' },
    ...bashCall(4, 1, 'grep needle hay.txt', out('t001_c1.txt')),
    modelCall(5, 2, { input_tokens: 1500, cached_tokens: 1000, cache_write_tokens: 100, output_tokens: 50 }),
    ...bashCall(6, 2, 'npm test', { ...out('t002_c1.txt'), exitCode: 1 }),
    // Refused before running (invalid arguments): no result record at all.
    { ts: t(7), turn: 2, kind: 'tool_call', tool: 'bash', args: '{"command": ""}' },
    modelCall(8, 3, { input_tokens: 5000, output_tokens: 400, purpose: 'compaction' }),
    { ts: t(9), turn: 3, kind: 'compaction', tokens_before: 3000, estimated_tokens_after: 800, reason: 'threshold' },
    // The model trimming its own context mid-turn is routine, not a compaction.
    { ts: t(9.5), turn: 3, kind: 'transcript_edit', when: 'mid-turn', tokens_before: 3000, tokens_after_est: 500 },
    modelCall(10, 4, { input_tokens: 900, output_tokens: 20 }),
    { ts: t(10.1), turn: 4, kind: 'assistant', text: 'Found the needle.' },
    { ts: t(12), turn: 4, kind: 'user', text: 'keep digging', images: 0 },
    modelCall(13, 5, { input_tokens: 800, output_tokens: 10 }),
    ...bashCall(13.1, 5, 'sleep 2', out('t005_c1.txt')),
    // The next request was stopped while streaming: the UI keeps what the
    // person read of the reply, with no model_call of its own.
    { ts: t(15), turn: 5, kind: 'assistant', text: 'partial freehand reply' },
    { ts: t(15.1), turn: 5, kind: 'interrupt' },
    { ts: t(15.5), turn: 5, kind: 'user', text: 'one more', images: 0 },
    modelCall(15.6, 6, { input_tokens: 1000, output_tokens: 10 }),
    { ts: t(15.7), turn: 6, kind: 'tool_call', tool: 'bash', args: JSON.stringify({ command: 'sleep 100' }) },
    { ts: t(15.8), turn: 6, kind: 'interrupt' },
    // The person's own /context edit that shrank the context IS a compaction.
    { ts: t(16), turn: 5, kind: 'transcript_edit', when: 'between turns', tokens_before: 4000, tokens_after_est: 1000 },
    { ts: t(16.5), turn: 5, kind: 'user', text: 'last try', images: 0 },
    modelCall(16.6, 7, { input_tokens: 1000, output_tokens: 0 }),
    { ts: t(16.7), turn: 7, kind: 'turn_end', status: 'error', summary: 'turnfailurereason: no final answer' },
  ];
  const path = writeFreehandSession(sessionsDir, MAIN, journal, {
    info: { title: 'Needle hunt in the freehand haystack' },
    outputs: {
      't001_c1.txt': '$ grep needle hay.txt\nneedle found at line 42\n',
      't002_c1.txt': '$ npm test\nFAIL freehand-boom\n',
      't005_c1.txt': '$ sleep 2\n',
    },
    images: { '0001.png': Buffer.from(PNG_B64, 'base64') },
  });
  // A torn trailing line: the journal is appended live.
  writeFileSync(path, `${readFileSync(path, 'utf8')}{"ts": ${t(17)}, "kind": "assi`);
}

function headlessJournal(): Record<string, unknown>[] {
  return [
    modelCall(601, 1, { input_tokens: 2000, output_tokens: 100 }),
    ...bashCall(602, 1, 'ls trench', { sessionsDir, id: HEADLESS, file: 't001_c1.txt' }),
    modelCall(603, 2, { input_tokens: 2500, cached_tokens: 2000, output_tokens: 40 }),
    { ts: t(603.1), turn: 2, kind: 'assistant', text: 'Trench charted.' },
    { ts: t(603.2), turn: 2, kind: 'finish', status: 'done', summary: 'Trench charted.' },
  ];
}

function writeHeadlessSession(): void {
  writeFreehandSession(sessionsDir, HEADLESS, headlessJournal(), {
    info: { interactive: false },
    created: '2026-08-01T09:10:00+0000',
    task: `${CONTEXT}chart the freehand trench\n`,
    outputs: { 't001_c1.txt': '$ ls trench\nparent-output-marker\n' },
  });
}

/** `--resume HEADLESS --fork`: the journal is copied, `log/outputs` is not. */
function writeFork(): void {
  writeFreehandSession(
    sessionsDir,
    FORK,
    [
      ...headlessJournal(),
      { ts: t(1300), turn: 2, kind: 'user', text: 'and the reef', images: 0 },
      modelCall(1301, 3, { input_tokens: 100, output_tokens: 10 }),
      { ts: t(1301.1), turn: 3, kind: 'assistant', text: 'Reef charted.' },
    ],
    { info: { interactive: false, title: 'Trench (branch)' }, created: '2026-08-01T09:20:00+0000' },
  );
}

/** A session ending on an interrupt, and a fork whose copied journal includes it. */
function writeInterruptPair(): void {
  const journal = [
    { ts: t(2410), turn: 0, kind: 'user', text: 'stop me midway', images: 0 },
    modelCall(2411, 1, { input_tokens: 100, output_tokens: 10 }),
    { ts: t(2411.1), turn: 1, kind: 'tool_call', tool: 'bash', args: JSON.stringify({ command: 'sleep 99' }) },
    { ts: t(2411.15), turn: 1, kind: 'reasoning', text: 'thought cut short' },
    { ts: t(2411.2), turn: 1, kind: 'interrupt' },
  ];
  writeFreehandSession(sessionsDir, INTR, journal, { created: '2026-08-01T09:40:00+0000' });
  writeFreehandSession(
    sessionsDir,
    INTR_FORK,
    [...journal, { ts: t(3000), turn: 2, kind: 'user', text: 'carry on', images: 0 }],
    { info: { title: 'Interrupt branch' }, created: '2026-08-01T09:50:00+0000' },
  );
}

/** A legacy `apply_patch` call updating each of `files` (absolute paths). */
function patchCall(s: number, turn: number, body: string): Record<string, unknown> {
  return { ts: t(s), turn, kind: 'tool_call', tool: 'apply_patch', args: JSON.stringify({ patch: body }) };
}
const update = (file: string) => `*** Update File: ${PATCH_CWD}/${file}\n@@\n-old ${file}\n+new ${file}\n`;
const patch = (...sections: string[]) => `*** Begin Patch\n${sections.join('')}*** End Patch`;

const patchResult = (s: number, extra: Record<string, unknown>) => ({
  ts: t(s),
  turn: 1,
  kind: 'tool_result',
  tool: 'apply_patch',
  ...extra,
});

function patchJournal(): Record<string, unknown>[] {
  const result = patchResult;
  return [
    { ts: t(1), turn: 0, kind: 'user', text: 'patch the freehand files', images: 0 },
    modelCall(2, 1),
    patchCall(
      3,
      1,
      patch(
        `*** Add File: ${PATCH_CWD}/added.ts\n+export const added = 1;\n`,
        update('edited.ts'),
        `*** Delete File: ${PATCH_CWD}/removed.ts\n`,
      ),
    ),
    result(3.5, { ok: true, files: [`${PATCH_CWD}/added.ts`, `${PATCH_CWD}/edited.ts`, `${PATCH_CWD}/removed.ts`] }),
    // No `ok` key: FreeHand's own export reads such a result as applied.
    patchCall(4, 1, patch(update('single.ts'))),
    result(4.5, {}),
    modelCall(5, 2),
    patchCall(6, 2, patch(update('rejected.ts'))),
    result(6.5, { ok: false, error: 'context not found in rejected.ts' }),
    patchCall(7, 2, patch(update('errored.ts'))),
    { ts: t(7.5), turn: 2, kind: 'tool_error', tool: 'apply_patch', error: 'invalid patch' },
    patchCall(8, 2, patch(update('interrupted.ts'))),
    { ts: t(8.5), turn: 2, kind: 'interrupt' },
    { ts: t(9), turn: 3, kind: 'user', text: 'try once more', images: 0 },
    modelCall(10, 3),
    // Refused or cut off: the conversation moves on without a result.
    patchCall(11, 3, patch(update('unconfirmed.ts'))),
    { ts: t(12), turn: 4, kind: 'user', text: 'stop there', images: 0 },
  ];
}

const patchInfo = { cwd: PATCH_CWD, project: PATCH_CWD };

function writePatchSession(): void {
  writeFreehandSession(sessionsDir, PATCH, patchJournal(), { info: { title: 'Legacy patches', ...patchInfo } });
}

/** A fork of PATCH that goes on to patch one file twice in a single call. */
function writePatchFork(): void {
  writeFreehandSession(
    sessionsDir,
    PATCH_FORK,
    [
      ...patchJournal(),
      modelCall(20, 5),
      patchCall(21, 5, patch(update('forked.ts'))),
      patchResult(21.5, { ok: true }),
      patchCall(22, 5, patch(update('forked.ts'))),
      patchResult(22.5, { ok: true }),
    ],
    { info: { title: 'Legacy patches (branch)', ...patchInfo }, created: '2026-08-01T10:00:00+0000' },
  );
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  writeMainSession();
  writeHeadlessSession();
  writeFork();
  writeInterruptPair();
  writePatchSession();
  writePatchFork();
  // A session dir FreeHand created but never ran: no journal, so not a session.
  mkdirSync(join(sessionsDir, '20260801-093000-dddddd'), { recursive: true });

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
  rmSync(work, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ method: 'GET', url });
type Session = {
  id: string;
  title: string;
  totalTokens: number;
  connectorId: string;
  models: string[];
  machineId?: string;
};
const sessionById = async (id: string): Promise<Session> =>
  (await get('/api/sessions')).json().find((s: Session) => s.id === id);
const detailOf = async (id: string) => (await get(`/api/sessions/${id}`)).json();
const blocksOf = (detail: { thread: { blocks: Record<string, unknown>[] }[] }) =>
  detail.thread.flatMap((turn) => turn.blocks);

describe('freehand session indexing', () => {
  it('lists every session with a journal, titled from session.json or the stripped first prompt', async () => {
    const sessions: Session[] = (await get('/api/sessions')).json();
    expect(sessions.map((s) => s.id).sort()).toEqual([MAIN, HEADLESS, FORK, INTR, INTR_FORK, PATCH, PATCH_FORK].sort());
    const main = sessions.find((s) => s.id === MAIN)!;
    expect(main.connectorId).toBe('freehand');
    expect(main.models).toContain('gpt-5.4');
    expect(main.title).toBe('Needle hunt in the freehand haystack');
    // No title: task.md is the first message, its <context> preamble stripped.
    expect(sessions.find((s) => s.id === HEADLESS)!.title).toBe('chart the freehand trench');
  });

  it('keeps cached and cache-write tokens out of input, and bills the compaction summary call', async () => {
    const main = await sessionById(MAIN);
    // 1000+200+300, 400+1000+100+50, the compaction call's 5000+400, 900+20, 800+10, 1000+10.
    expect(main.totalTokens).toBe(1500 + 1550 + 5400 + 920 + 810 + 1010 + 1000);
  });

  it('counts a fork copy of a billed call once', async () => {
    expect((await sessionById(HEADLESS)).totalTokens).toBe(2100 + 2540);
    expect((await sessionById(FORK)).totalTokens).toBe(110);
  });

  it('keeps the <context> preamble out of search', async () => {
    const { sessions: hits } = (await get('/api/search?q=ctx-preamble-marker')).json();
    expect(hits).toEqual([]);
    const { sessions: found } = (await get('/api/search?q=haystack')).json();
    expect(found.some((r: { sessionId: string }) => r.sessionId === MAIN)).toBe(true);
  });
});

describe('freehand session detail', () => {
  it('reads context from the last prompt-sized call, and counts only real compactions', async () => {
    const { meta } = await detailOf(MAIN);
    // The last model_call's prompt — never the bigger compaction summary request.
    expect(meta.contextTokens).toBe(1000);
    // The `compaction` record and the person's shrinking edit; not the model's own trim.
    expect(meta.compactionCount).toBe(2);
  });

  it('renders reasoning, the image, bash output and exit codes', async () => {
    const detail = await detailOf(MAIN);
    const flat = blocksOf(detail);
    const all = JSON.stringify(detail.thread);
    expect(all).not.toContain('ctx-preamble-marker');
    expect(all).toContain('find the freehand needle [Image #1]');

    const thinking = flat.find((b) => b.type === 'thinking') as { thinking: string };
    expect(thinking.thinking).toContain('let me grep the freehand haystack');

    const attachments = flat.filter((b) => b.kind === 'attachment') as { attachment: unknown }[];
    expect(attachments).toHaveLength(1);
    expect(attachments[0]!.attachment).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG_B64 },
    });

    type Tool = { name: string; input: { command: string }; result?: { isError: boolean; content: unknown } };
    const tools = flat.filter((b) => b.kind === 'tool') as unknown as Tool[];
    const grep = tools.find((b) => b.input.command === 'grep needle hay.txt')!;
    expect(grep.name).toBe('Bash');
    expect(grep.result!.isError).toBe(false);
    const grepOut = JSON.stringify(grep.result!.content);
    expect(grepOut).toContain('needle found at line 42');
    expect(grepOut).not.toContain('$ grep');

    const failed = tools.find((b) => b.input.command === 'npm test')!;
    expect(failed.result!.isError).toBe(true);
    expect(JSON.stringify(failed.result!.content)).toContain('FAIL freehand-boom');
    // The refused call has no result rather than a made-up one.
    expect(tools.find((b) => b.input.command === '')!.result).toBeUndefined();
    // The command the person stopped is closed by the interrupt, not counted as failed.
    expect(tools.find((b) => b.input.command === 'sleep 100')!.result!.isError).toBe(false);

    expect(all).toContain('Found the needle.');
    expect(all).toContain('partial freehand reply');
    // How a failed turn ended is shown, not dropped.
    expect(all).toContain('turnfailurereason');
  });

  it('gives an interrupted partial reply its own row instead of merging it into the previous call', async () => {
    const { parseFreehandSession } = await import('../src/connectors/freehand/normalize.js');
    const session = parseFreehandSession(join(sessionsDir, MAIN, 'log', 'journal.jsonl'))!;
    const assistants = session.events.filter((e) => e.type === 'assistant');
    const partial = assistants.find((e) => JSON.stringify(e.message.content).includes('partial freehand reply'))!;
    expect(partial.message.usage).toBeUndefined();
    // Every row shown has content: the compaction summary call is billed, never an empty turn.
    expect(assistants.every((e) => (e.message.content as unknown[]).length > 0)).toBe(true);
    expect(JSON.stringify(partial.message.content)).not.toContain('sleep 2');
  });

  it('shows a headless run once: its task, and its reply without the repeated finish summary', async () => {
    const all = JSON.stringify((await detailOf(HEADLESS)).thread);
    expect(all).toContain('chart the freehand trench');
    expect(all.split('Trench charted.')).toHaveLength(2);
  });

  it("reads a fork's copied tool output from the parent session's dir", async () => {
    const all = JSON.stringify((await detailOf(FORK)).thread);
    expect(all).toContain('parent-output-marker');
    expect(all).toContain('Reef charted.');
  });
});

describe('freehand legacy apply_patch', () => {
  type Tool = { name: string; input: Record<string, unknown>; result?: { isError: boolean; content: unknown } };
  const pathOf = (b: Tool): string =>
    String(b.input.file_path ?? '') || (String(b.input.patch ?? '').match(/File: (\S+)/)?.[1] ?? '');

  it('lists only the files of patches whose result confirms they applied', async () => {
    const { projectIdFromCwd } = await import('../src/data/project-id.js');
    const byFile = (await get(`/api/analytics/impact?groupBy=file&project=${projectIdFromCwd(PATCH_CWD)}`)).json();
    expect(byFile.rows.map((r: { key: string }) => r.key).sort()).toEqual(
      ['added.ts', 'edited.ts', 'forked.ts', 'removed.ts', 'single.ts'].map((f) => `${PATCH_CWD}/${f}`),
    );
  });

  it("counts a fork's copied edits once, and keeps its own edits of one file in one call apart", async () => {
    const { projectIdFromCwd } = await import('../src/data/project-id.js');
    const byFile = (await get(`/api/analytics/impact?groupBy=file&project=${projectIdFromCwd(PATCH_CWD)}`)).json();
    const edits = Object.fromEntries(
      byFile.rows.map((r: { key: string; edits: number; sessions: number }) => [
        r.key.replace(`${PATCH_CWD}/`, ''),
        [r.edits, r.sessions],
      ]),
    );
    expect(edits).toEqual({
      'added.ts': [1, 1],
      'edited.ts': [1, 1],
      'removed.ts': [1, 1],
      'single.ts': [1, 1],
      'forked.ts': [2, 1],
    });
    expect(byFile.totals.sessions).toBe(2);
  });

  it('fans an applied patch out per file and keeps failed or unconfirmed calls raw', async () => {
    const tools = blocksOf(await detailOf(PATCH)).filter((b) => b.kind === 'tool') as unknown as Tool[];
    const byFile = new Map(tools.map((b) => [pathOf(b).replace(`${PATCH_CWD}/`, ''), b]));
    expect(byFile.get('added.ts')).toMatchObject({
      name: 'Write',
      input: { content: 'export const added = 1;' },
      result: { isError: false },
    });
    expect(byFile.get('edited.ts')).toMatchObject({
      name: 'MultiEdit',
      input: { edits: [{ old_string: 'old edited.ts', new_string: 'new edited.ts' }] },
    });
    expect(byFile.get('removed.ts')!.name).toBe('Edit');
    expect(byFile.get('single.ts')).toMatchObject({ name: 'MultiEdit', result: { isError: false } });

    for (const file of ['rejected.ts', 'errored.ts', 'interrupted.ts', 'unconfirmed.ts']) {
      expect(byFile.get(file)!.name, file).toBe('apply_patch');
    }
    expect(byFile.get('rejected.ts')!.result).toMatchObject({ isError: true });
    expect(JSON.stringify(byFile.get('rejected.ts')!.result!.content)).toContain('context not found');
    expect(byFile.get('errored.ts')!.result).toMatchObject({ isError: true });
    expect(byFile.get('interrupted.ts')!.result!.isError).toBe(false);
    expect(byFile.get('unconfirmed.ts')!.result).toBeUndefined();
  });
});

describe('freehand interrupts', () => {
  const MARKER = '[Request interrupted by user]';

  it('lands the marker after the interrupted partial reply, without touching the title', async () => {
    const { parseFreehandSession } = await import('../src/connectors/freehand/normalize.js');
    const session = parseFreehandSession(join(sessionsDir, MAIN, 'log', 'journal.jsonl'))!;
    const rows = session.events.filter((e) => e.type === 'user' || e.type === 'assistant');
    const text = (e: (typeof rows)[number]) => JSON.stringify(e.message.content);
    const partial = rows.findIndex((e) => text(e).includes('partial freehand reply'));
    expect(rows[partial]!.type).toBe('assistant');
    expect(rows[partial + 1]!.type).toBe('user');
    expect(text(rows[partial + 1]!)).toBe(JSON.stringify([{ type: 'text', text: MARKER }]));
    expect(rows.filter((e) => text(e).includes(MARKER))).toHaveLength(2);
    expect((await sessionById(MAIN)).title).toBe('Needle hunt in the freehand haystack');
    expect((await sessionById(INTR)).title).toBe('stop me midway');
  });

  it('counts each interrupt once across a session and the fork that copies it', async () => {
    const { rows } = (await get('/api/analytics/errors')).json() as {
      rows: { connectorId: string; interrupts: number | null }[];
    };
    // MAIN has two, PATCH one; INTR has one, and its fork's copy of it is not counted again.
    expect(rows.find((r) => r.connectorId === 'freehand')!.interrupts).toBe(4);
    const agents = (await get('/api/analytics/agents')).json() as {
      rows: { connectorId: string; interrupts: number | null }[];
    };
    expect(agents.rows.find((a) => a.connectorId === 'freehand')!.interrupts).toBe(4);
  });

  it('reads a session that ends on an interrupt as idle', async () => {
    const { parseFreehandSession } = await import('../src/connectors/freehand/normalize.js');
    const { assembleThread, buildSubagentRuns } = await import('../src/data/parser.js');
    const { deriveLiveState } = await import('../src/data/live-state.js');
    const session = parseFreehandSession(join(sessionsDir, INTR, 'log', 'journal.jsonl'))!;
    const thread = assembleThread(session.events as never);
    const live = deriveLiveState({
      connectorId: 'freehand',
      thread,
      runs: buildSubagentRuns(thread, []),
      nowMs: Date.parse('2026-08-01T09:41:00.000Z'),
      windowMs: 15 * 60_000,
    });
    expect(live.state).toBe('idle');
  });
});

describe('freehand forks on a sync mirror', () => {
  const MACHINE = randomUUID();
  const PARENT = '20260801-100000-a1a1a1';
  const PARENT_FORK = '20260801-101000-a2a2a2';
  // Forks HEADLESS, whose id the local machine also holds with its own output.
  const HEADLESS_FORK = '20260801-092500-c2c2c2';
  let mirror: string;

  beforeAll(async () => {
    const home = process.env.CLAUDESCOPE_HOME!;
    writeMirrorMachine(join(home, 'mirror'), MACHINE, { id: MACHINE, name: 'other-box' });
    mirror = mirrorRoot(join(home, 'mirror'), MACHINE, 'freehand');
    // The recorded output paths name the other machine's home; only the last two names matter.
    const out = (id: string, file: string) => ({ sessionsDir: '/home/someone/.freehand/sessions', id, file });

    const parentJournal = [
      { ts: t(5000), turn: 0, kind: 'user', text: 'survey the mirror shoal', images: 0 },
      modelCall(5001, 1, { input_tokens: 2000, output_tokens: 100 }),
      ...bashCall(5002, 1, 'ls shoal', out(PARENT, 't001_c1.txt')),
      modelCall(5003, 2, { input_tokens: 500, output_tokens: 40 }),
      { ts: t(5003.1), turn: 2, kind: 'assistant', text: 'Shoal surveyed.' },
    ];
    writeFreehandSession(mirror, PARENT, parentJournal, {
      created: '2026-08-01T10:23:20+0000',
      outputs: { 't001_c1.txt': '$ ls shoal\nmirror-shoal-output\n' },
    });
    writeFreehandSession(
      mirror,
      PARENT_FORK,
      [
        ...parentJournal,
        { ts: t(5600), turn: 3, kind: 'user', text: 'and the lagoon', images: 0 },
        modelCall(5601, 3, { input_tokens: 100, output_tokens: 10 }),
      ],
      { created: '2026-08-01T10:33:20+0000' },
    );

    writeFreehandSession(mirror, HEADLESS, headlessJournal(), {
      info: { interactive: false },
      created: '2026-08-01T09:10:00+0000',
      task: `${CONTEXT}chart the freehand trench\n`,
      outputs: { 't001_c1.txt': '$ ls trench\nmirror-trench-output\n' },
    });
    writeFreehandSession(
      mirror,
      HEADLESS_FORK,
      [
        ...headlessJournal(),
        { ts: t(1500), turn: 3, kind: 'user', text: 'and the ridge', images: 0 },
        modelCall(1501, 3, { input_tokens: 30, output_tokens: 3 }),
      ],
      { info: { interactive: false }, created: '2026-08-01T09:25:00+0000' },
    );

    const { reindex } = await import('../src/data/index.js');
    await reindex();
  });

  it("reads a fork's copied output from its parent on the same mirror, and bills the copy once", async () => {
    const parent = await sessionById(PARENT);
    expect(parent.machineId).toBe(MACHINE);
    expect(parent.totalTokens).toBe(2100 + 540);
    const fork = await sessionById(PARENT_FORK);
    expect(fork.machineId).toBe(MACHINE);
    expect(fork.totalTokens).toBe(110);
    const all = JSON.stringify((await detailOf(PARENT_FORK)).thread);
    expect(all).toContain('mirror-shoal-output');
  });

  it("never reads a local session's output for a mirror fork of the same parent id", async () => {
    expect((await sessionById(HEADLESS_FORK)).totalTokens).toBe(33);
    const mirrored = JSON.stringify((await detailOf(HEADLESS_FORK)).thread);
    expect(mirrored).toContain('mirror-trench-output');
    expect(mirrored).not.toContain('parent-output-marker');
    // The local fork still reads the local parent.
    const local = JSON.stringify((await detailOf(FORK)).thread);
    expect(local).toContain('parent-output-marker');
    expect(local).not.toContain('mirror-trench-output');
    // The local HEADLESS keeps the session; its mirror copy is shadowed.
    expect((await sessionById(HEADLESS)).machineId).not.toBe(MACHINE);
  });
});

describe('freehand files that land after the journal reading them', () => {
  it('re-indexes a failed call once its synced output arrives', async () => {
    const LATE = '20260801-095500-abcdef';
    writeFreehandSession(sessionsDir, LATE, [
      { ts: t(3300), turn: 0, kind: 'user', text: 'run the late check', images: 0 },
      modelCall(3301, 1, { input_tokens: 10, output_tokens: 1 }),
      ...bashCall(3302, 1, 'false', { sessionsDir, id: LATE, file: 't001_c1.txt', exitCode: 1 }),
    ]);
    const { reindex } = await import('../src/data/index.js');
    const search = async () =>
      (await get('/api/search?q=latearrivalfailure&literal=true')).json().sessions.map((s: { sessionId: string }) => s.sessionId);
    await reindex();
    expect(await search()).toEqual([]);

    // A download renames the output in later, touching only the outputs dir.
    const outputs = join(sessionsDir, LATE, 'log', 'outputs');
    writeFileSync(join(outputs, 't001_c1.txt'), '$ false\nlatearrivalfailure\n');
    const later = new Date(Date.now() + 60_000);
    utimesSync(outputs, later, later);
    await reindex();
    expect(await search()).toEqual([LATE]);
  });
  it('marks a fork whose parent lands after it once the parent appears', async () => {
    const PARENT = '20260801-110000-b1b1b1';
    const CHILD = '20260801-111000-b2b2b2';
    const journal = [
      { ts: t(7200), turn: 0, kind: 'user', text: 'chart the shelf', images: 0 },
      modelCall(7201, 1, { input_tokens: 40, output_tokens: 4 }),
      { ts: t(7201.1), turn: 1, kind: 'assistant', text: 'Shelf charted.' },
    ];
    writeFreehandSession(
      sessionsDir,
      CHILD,
      [...journal, { ts: t(7700), turn: 2, kind: 'user', text: 'and the slope', images: 0 }],
      { created: '2026-08-01T11:10:00+0000' },
    );
    const { reindex } = await import('../src/data/index.js');
    const { getConnection, queryRows } = await import('../src/db/duckdb.js');
    const copied = async () =>
      Number(
        (
          await queryRows(
            await getConnection(),
            `SELECT count(*) AS n FROM events WHERE session_id = '${CHILD}' AND forked_from_session_id IS NOT NULL`,
          )
        )[0]!.n,
      );
    await reindex();
    expect(await copied()).toBe(0);

    writeFreehandSession(sessionsDir, PARENT, journal, { created: '2026-08-01T11:00:00+0000' });
    await reindex();
    expect(await copied()).toBeGreaterThan(0);
  });
});
