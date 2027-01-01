import { afterEach, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { localPath, startWriter, summariesDb, summarySql, writeSummaries, type SummaryRow, type Writer } from './antigravity-summaries-fixture.js';
import { bumpMtime } from './helpers.js';
import { writeAgentSession } from './mirror-fixture.js';
import { bucketText } from './sync-bucket-reader.js';
import { newServer, openMachine, textUnder, uploadedPaths, uploadedText, type Machine, type Server } from './sync-storages-fixture.js';
import { hex } from './sync-upload-fixture.js';

const SUMMARIES = 'conversation_summaries.jsonl';
const OPTED = '/tmp/summaries-opted';
const NEVER = '/tmp/summaries-never';

const chat = (label: string, row: Omit<SummaryRow, 'id'>) => ({
  id: randomUUID(), title: `title-${label}-${hex()}`, content: `text-${label}-${hex()}`, prompt: `prompt-${label}-${hex()}`, ...row,
});
const opted = chat('opted', { workspace: [OPTED, NEVER] });
const unnamed = chat('unnamed', { workspace: [OPTED], title: '' });
const never = chat('never', { workspace: [NEVER] });
const outside = chat('outside', { project: 'outside-of-project' });
const chats = [opted, unnamed, never, outside];

let server: Server;
let work: Machine;
let reader: Machine;
let root: string;
let app: Writer | undefined;

beforeAll(async () => {
  server = await newServer('summaries');
  work = await openMachine('summaries-work');
  root = work.box.localRoots.antigravity;
  for (const { id, prompt } of chats) writeAgentSession('antigravity', root, { sessionId: id, prompt });
  // As in the desktop app, only the database names the folders.
  rmSync(join(root, 'history.jsonl'));
  writeSummaries(root, chats.slice(1));
  app = await startWriter(summariesDb(root));
  await app.exec(summarySql(opted));
  await work.reindex();
  work.assign(localPath(OPTED), work.addStorage(server));
  reader = await openMachine('summaries-reader');
  reader.addStorage(server, { download: true });
});
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const shared = [opted.id, unnamed.id];
const shownOn = async (machine: Machine): Promise<unknown[]> =>
  (await machine.sessions(shared)).map((s) => ({ id: s.id, project: s.project_cwd, title: s.title }));
const expected = (title: string) =>
  [{ id: opted.id, project: localPath(OPTED), title }, { id: unnamed.id, project: localPath(OPTED), title: unnamed.prompt }].sort((a, b) =>
    a.id < b.id ? -1 : 1,
  );

/** What this machine shows is on the other one after an upload, which holds nothing of the other sessions. */
async function expectSynced(title: string): Promise<void> {
  await work.reindex();
  expect(await shownOn(work)).toEqual(expected(title));
  await work.push();
  expect(uploadedPaths(server, work.id)).toEqual(
    [...shared.map((id) => `brain/${id}/.system_generated/logs/transcript_full.jsonl`), SUMMARIES].sort(),
  );
  const lines = uploadedText(server, work.id, 'antigravity', SUMMARIES)!.split('\n').filter(Boolean);
  expect(lines.map((l) => shared.filter((id) => l.includes(id)))).toEqual(expect.arrayContaining(shared.map((id) => [id])));
  expect(lines).toHaveLength(shared.length);

  await reader.pull();
  expect((await reader.sessions()).map((s) => s.id)).toEqual([...shared].sort());
  expect(await shownOn(reader)).toEqual(expected(title));
  for (const text of [bucketText(server.fake, server.keys), textUnder(reader.box.home)]) {
    for (const c of [never, outside]) for (const trace of [c.id, c.title, c.prompt]) expect(text).not.toContain(trace);
    for (const c of chats) expect(text).not.toContain(c.content);
    expect(text).not.toContain('summaries-never');
  }
}

it('another machine shows the folder and the title of the opted-in sessions, and nothing of the others is uploaded', async () => {
  expect(['-wal', '-shm'].map((s) => existsSync(`${summariesDb(root)}${s}`))).toEqual([true, true]);
  await expectSynced(opted.title);

  opted.title = `title-renamed-${hex()}`;
  await app!.exec(summarySql(opted));
  await expectSynced(opted.title);
});

it('another machine keeps them while the database cannot be read here', async () => {
  const path = summariesDb(root);
  const original = readFileSync(path);
  writeFileSync(path, 'not a database '.repeat(500));
  try {
    bumpMtime(join(root, 'brain', opted.id, '.system_generated', 'logs', 'transcript_full.jsonl'));
    await expectSynced(opted.title);
  } finally {
    writeFileSync(path, original);
  }
});
