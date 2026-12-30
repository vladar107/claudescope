import { beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FakeRequest } from './fake-s3.js';
import { bucketText } from './sync-bucket-reader.js';
import {
  holds,
  newServer,
  openMachine,
  strayObjects,
  traces,
  uploadedPaths,
  type Machine,
  type Server,
  type Session,
} from './sync-storages-fixture.js';
import { nextTurn } from './sync-upload-fixture.js';

const STAYS = '/tmp/stops/stays';
const MOVES = '/tmp/stops/moves';
/** More than any of these moves needs, so that a loop that never ends fails. */
const MAX_REQUESTS = 80;

type Mode = 'fails once' | 'is the first of an outage' | 'is the last before a kill';

let work: Machine;
let reader: Machine;
let from: Server;
let to: Server;
let fromId: string;
let toId: string;
let stays: Session;
const moving: Session[] = [];
let native: Record<string, unknown>[];
let usage: Record<string, unknown>;

beforeAll(async () => {
  from = await newServer('from');
  to = await newServer('to');
  work = await openMachine('stops-work');
  fromId = work.addStorage(from);
  toId = work.addStorage(to);
  stays = work.write('junie', STAYS, 'stays');
  moving.push(
    work.write('claude-code', MOVES, 'here'),
    work.write('junie', MOVES, 'here'),
    work.write('junie', MOVES, 'gone'),
    work.write('pi', MOVES, 'gone'),
  );
  await work.reindex();
  work.assign(STAYS, fromId);
  work.assign(MOVES, fromId);
  await work.push();
  const [grown, , junieGone, piGone] = moving as [Session, Session, Session, Session];
  appendFileSync(grown.path, nextTurn({ ...grown, sessionId: grown.id }));
  await work.reindex();
  await work.push();
  const ids = moving.map((s) => s.id);
  native = await work.sessions(ids);
  usage = await work.usage(ids);

  rmSync(piGone.path);
  rmSync(dirname(junieGone.path), { recursive: true });
  const index = join(work.box.localRoots.junie, 'index.jsonl');
  const lines = readFileSync(index, 'utf8').split('\n');
  writeFileSync(index, lines.filter((l) => !l.includes(junieGone.id)).join('\n'));
  await work.reindex();

  reader = await openMachine('stops-reader');
  reader.addStorage(from, { download: true });
  reader.addStorage(to, { download: true });
  await reader.pull();
});

/** Runs a push in which the k-th request to the two storages goes wrong. Returns whether the push got that far. */
async function pushStoppedAt(k: number, mode: Mode): Promise<{ reached: boolean; request: string }> {
  const saved = join(work.box.work, 'state-at-the-kill');
  let n = 0;
  let request = '';
  let changed = true;
  const onRequest = (label: string) => (r: FakeRequest) => {
    n++;
    const missing = changed ? moving.filter((s) => ![from, to].some((server) => holds(server, work.id, s))) : [];
    changed = r.method === 'PUT' || r.method === 'DELETE';
    if (missing.length > 0) lost.push(`before request ${n} of ${k}, ${mode}: ${missing.map((s) => s.agent).join()}`);
    if (n === k) {
      request = `${label} ${r.method} ${r.key ?? 'list'}`;
      if (mode === 'is the last before a kill') return work.saveStateTo(saved);
      throw new Error('stopped');
    }
    if (n > k && mode !== 'fails once') throw new Error('stopped');
  };
  from.fake.onRequest = onRequest('old');
  to.fake.onRequest = onRequest('new');
  await work.push();
  from.fake.onRequest = undefined;
  to.fake.onRequest = undefined;
  const reached = n >= k;
  if (reached && mode === 'is the last before a kill') work.restart(saved);
  else if (reached && mode === 'is the first of an outage') work.restart();
  return { reached, request };
}

const lost: string[] = [];

async function expectCountedOnce(when: string): Promise<void> {
  const ids = moving.map((s) => s.id);
  await reader.pull();
  expect(await reader.sessions(ids), when).toEqual(native);
  expect(await reader.usage(ids), when).toEqual(usage);
}

const isDone = (): boolean => work.status(fromId).moved.some((m) => m.cwd === MOVES && m.at !== undefined);

function expectOnlyIn(target: Server, other: Server, when: string): void {
  for (const s of moving) {
    expect(holds(target, work.id, s), `${s.agent} in the target ${when}`).toBe(true);
    expect(uploadedPaths(other, work.id), `${s.agent} in the other one ${when}`).not.toContain(s.relPath);
  }
  expect(strayObjects(other, work.id), when).toEqual([]);
  const text = bucketText(other.fake, other.keys);
  for (const trace of moving.flatMap(traces)) expect(text, when).not.toContain(trace);
  expect(holds(from, work.id, stays), when).toBe(true);
}

describe('a move that stops', () => {
  it.each<Mode>(['fails once', 'is the first of an outage', 'is the last before a kill'])(
    'loses and repeats no session when any one request %s, and the next push finishes it',
    async (mode) => {
      let k = 0;
      for (;;) {
        expect(++k).toBeLessThan(MAX_REQUESTS);
        work.assign(MOVES, toId);
        const { reached, request } = await pushStoppedAt(k, mode);
        const when = `after request ${k} (${request}) ${mode}`;
        expect(lost).toEqual([]);
        await expectCountedOnce(when);
        // A second one only if the old storage gave up a segment while the new one was reading it.
        for (let i = 0; reached && i < 2 && !isDone(); i++) await work.push();
        expectOnlyIn(to, from, when);
        expect(work.status(fromId).moved, when).toEqual([{ cwd: MOVES, at: expect.any(String), unknownFiles: 0 }]);
        expect(work.status(fromId).leaving, when).toEqual([]);
        if (!reached) break;

        work.assign(MOVES, fromId);
        await work.push();
        expectOnlyIn(from, to, `${when}, moved back`);
      }
      expect(k).toBeGreaterThan(15);
      await expectCountedOnce('in the new storage only');
      work.assign(MOVES, fromId);
      await work.push();
      expectOnlyIn(from, to, 'at the end');
    },
    180_000,
  );
});
