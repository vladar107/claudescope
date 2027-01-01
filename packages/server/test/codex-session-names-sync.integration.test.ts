import { afterEach, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addNames, namesFile } from './codex-names-fixture.js';
import { compressRollout } from './compressed-rollout-fixture.js';
import { writeAgentSession } from './mirror-fixture.js';
import { bucketText } from './sync-bucket-reader.js';
import { newServer, openMachine, textUnder, uploadedPaths, uploadedText, type Machine, type Server } from './sync-storages-fixture.js';
import { hex, relTo } from './sync-upload-fixture.js';
import { chmodStopsReads, lock, unlock } from './unreadable-fixture.js';

const NAMES = 'session_index.jsonl';
const OPTED = '/tmp/names-opted';
const NEVER = '/tmp/names-never';

const chat = (label: string, cwd: string) => {
  const prompt = `prompt-${label}-${hex()} that is longer than the name which Codex cuts from it`;
  return { id: randomUUID(), cwd, prompt, title: `name-${label}-${hex()}`, derived: false };
};
type Chat = ReturnType<typeof chat>;
const plain = chat('plain', OPTED);
const packed = chat('packed', OPTED);
const cut = chat('cut', OPTED);
const unnamed = chat('unnamed', OPTED);
const never = chat('never', NEVER);
const opted = [plain, packed, cut, unnamed];

let server: Server;
let work: Machine;
let reader: Machine;
let root: string;
const paths = new Map<Chat, string>();

const rename = (c: Chat, title: string): void => {
  c.title = title;
  addNames(root, [c.id, title]);
};

beforeAll(async () => {
  server = await newServer('names');
  work = await openMachine('names-work');
  root = work.box.localRoots.codex;
  for (const c of [...opted, never]) {
    paths.set(c, writeAgentSession('codex', root, { sessionId: c.id, cwd: c.cwd, prompt: c.prompt }));
    if (c !== unnamed) addNames(root, [c.id, c.prompt.slice(0, 36)]);
  }
  compressRollout(paths.get(packed)!);
  for (const c of [plain, packed, never]) addNames(root, [c.id, c.title]);
  await work.reindex();
  work.assign(OPTED, work.addStorage(server));
  reader = await openMachine('names-reader');
  reader.addStorage(server, { download: true });
});
afterEach(unlock);

const transcripts = (): string[] => opted.map((c) => relTo(root, paths.get(c)!));
const titlesOn = (machine: Machine): Promise<Record<string, unknown>[]> =>
  machine.rows(`SELECT id, title, title_derived FROM sessions WHERE project_cwd <> '${NEVER}' ORDER BY id`);

/** What this machine shows is on the other one after an upload, which holds nothing of the other project. */
async function expectSynced(): Promise<void> {
  await work.reindex();
  const here = await titlesOn(work);
  expect(here).toHaveLength(opted.length);
  for (const c of [plain, packed]) expect(here).toContainEqual({ id: c.id, title: c.title, title_derived: false });
  for (const c of [cut, unnamed]) expect(here).toContainEqual({ id: c.id, title: c.prompt, title_derived: true });
  await work.push();
  expect(uploadedPaths(server, work.id)).toEqual([...transcripts(), NAMES].sort());

  await reader.pull();
  expect(await titlesOn(reader)).toEqual(here);
  expect(await reader.sessions()).toHaveLength(opted.length);
  for (const text of [bucketText(server.fake, server.keys), textUnder(reader.box.home)]) {
    for (const trace of [never.id, never.title, never.prompt.slice(0, 20), NEVER]) expect(text).not.toContain(trace);
  }
}

it('another machine shows the names of the opted-in sessions, also after a rename, and gets none of the others', async () => {
  await expectSynced();

  for (const c of [plain, packed, never]) rename(c, `renamed-${hex()}`);
  await expectSynced();
  const ids = uploadedText(server, work.id, 'codex', NAMES)!.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id);
  expect([...new Set(ids)].sort()).toEqual([plain.id, packed.id, cut.id].sort());
});

it.skipIf(!chmodStopsReads)('another machine keeps them while the file cannot be read here', async () => {
  lock(namesFile(root));
  await expectSynced();
  unlock();
  rename(plain, `readable-${hex()}`);
  await expectSynced();
});
