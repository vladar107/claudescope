import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionMeta } from '@claudescope/shared';
import { anthropicKey, githubToken } from '../../shared/test/fake-secrets.js';
import { bashCall, FREEHAND_T0, modelCall, writeFreehandSession } from './freehand-fixture.js';
import { envDir } from './golden-fixtures/shared.js';
import { bumpMtime, jsonl } from './helpers.js';
import { scanAll } from './index-upgrade-fixture.js';
import { rows } from './mirror-fixture.js';
import {
  chmodStopsReads, folderStopsReads, indexedOf, lock, passOf, settle, startServer, unlock, whileReadFails, type Indexed, type Server,
} from './unreadable-fixture.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const id = 'freehand-secrets';
const sessionsDir = envDir('FREEHAND_SESSIONS_DIR');
const outputs = join(sessionsDir, id, 'log', 'outputs');
const unreadable = join(outputs, 't2.txt');
const journal = writeFreehandSession(sessionsDir, id, [
  { ts: FREEHAND_T0, turn: 0, kind: 'user', text: 'print the keys', images: 0 },
  modelCall(1, 1),
  ...bashCall(2, 1, 'cat one', { sessionsDir, id, file: 't1.txt' }),
  modelCall(4, 2),
  ...bashCall(5, 1, 'cat two', { sessionsDir, id, file: 't2.txt' }),
], { outputs: { 't1.txt': `one ${anthropicKey()}\n`, 't2.txt': `two ${githubToken()}\n` } });
const original = readFileSync(journal);

const bothFound = { scan: { found: 2 }, kinds: ['anthropic-key', 'github-token'] };

let server: Server = await startServer();
let before: Indexed;

async function shown(): Promise<{ scan: SessionMeta['secrets']; kinds: string[] }> {
  const { withSecretScans, secretsOfSession } = await import('../src/data/secrets/session-secrets.js');
  const [meta] = await withSecretScans([{ id } as SessionMeta]);
  return { scan: meta!.secrets, kinds: (await secretsOfSession(id)).map((s) => s.kind).sort() };
}
const indexedRows = async (): Promise<Omit<Indexed, 'cache'>> => {
  const { cache: _, ...tables } = await indexedOf('freehand');
  return tables;
};
const rowsBefore = (): Omit<Indexed, 'cache'> => {
  const { cache: _, ...tables } = before;
  return tables;
};

/** One pass that leaves the delay of a retry as it is. Every scan raises the data version. */
async function nextPass(): Promise<{ reindexed: number; failed: number; changed: boolean }> {
  const version = server.getDataVersion();
  const { reindexed, failed } = await server.reindex();
  return { reindexed, failed, changed: server.getDataVersion() !== version };
}
const idlePass = { reindexed: 0, failed: 0, changed: false };
const scanPass = { reindexed: 0, failed: 0, changed: true };

/** Even with all delays expired: as long as access is denied, another attempt would find the same. */
async function expectIdle(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    server.expireFailedLoadBackoffForTests();
    expect(await nextPass()).toEqual(idlePass);
    expect(server.hasUnscannedFiles()).toBe(false);
  }
}

/** The scan of an earlier version, whose cache is gone. It missed one secret and found one that no longer counts. */
async function forgetScan(): Promise<void> {
  await rows(`UPDATE secret_scans SET revision = 'earlier'`);
  await rows(`UPDATE secret_findings SET kind = 'jwt', masked = 'earlier' WHERE kind = 'anthropic-key'`);
  rmSync(server.ndjsonCache('freehand').path(journal));
}
const partlyFound = { scan: { found: 3, notScanned: true }, kinds: ['anthropic-key', 'github-token', 'jwt'] };

async function restart(): Promise<void> {
  server = await startServer(server);
  // The first pass leaves the scans to the next ones.
  expect(await server.reindex()).toMatchObject({ reindexed: 0, failed: 0 });
  await scanAll(server);
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  writeFileSync(journal, original);
  bumpMtime(journal);
  await settle(server);
  await scanAll(server);
  expect(await shown()).toEqual(bothFound);
  before = await indexedOf('freehand');
});
afterEach(() => {
  unlock();
  vi.restoreAllMocks();
});
afterAll(() => server.closeConnection());

describe('a scan for secrets that has a session prepared again', () => {
  it.skipIf(!chmodStopsReads).each([
    'no restart', 'a restart before it is readable', 'a restart after it is readable',
  ])('keeps what it cannot read as not scanned, and completes it without a load once it can (%s)', async (when) => {
    await forgetScan();
    lock(unreadable);
    await restart();
    const expectPartial = async (): Promise<void> => {
      expect(await shown()).toEqual(partlyFound);
      expect(await indexedRows()).toEqual(rowsBefore());
      expect(server.hasOutdatedFiles()).toBe(false);
      await expectIdle();
    };
    await expectPartial();
    if (when === 'a restart before it is readable') {
      await restart();
      await expectPartial();
    }

    unlock();
    if (when === 'a restart after it is readable') await restart();
    else expect(await nextPass()).toEqual(scanPass);
    expect(await shown()).toEqual(bothFound);
    expect(await indexedOf('freehand')).toEqual(before);
    await expectIdle();
    await restart();
    expect(await shown()).toEqual(bothFound);
  });

  it.skipIf(!folderStopsReads)('is repeated after a delay, not in every pass, when a read fails although access is granted', async () => {
    await forgetScan();
    await whileReadFails(unreadable, async (repair) => {
      await restart();
      for (let i = 0; i < 2; i++) {
        expect(await shown()).toEqual(partlyFound);
        for (let n = 0; n < 2; n++) expect(await nextPass()).toEqual(idlePass);
        expect(server.hasUnscannedFiles()).toBe(false);
        server.expireFailedLoadBackoffForTests();
        expect(await nextPass()).toEqual(scanPass);
      }
      repair();
      server.expireFailedLoadBackoffForTests();
      expect(await nextPass()).toEqual(scanPass);
      expect(await shown()).toEqual(bothFound);
      expect(await indexedOf('freehand')).toEqual(before);
      await expectIdle();
    });
  });

  it('is complete although an output is missing', async () => {
    await forgetScan();
    const { atime, mtime } = statSync(outputs);
    renameSync(unreadable, `${unreadable}.aside`);
    // The time of the folder counts as that of the session, which would be loaded again.
    utimesSync(outputs, atime, mtime);
    try {
      await restart();
      const { scan, kinds } = await shown();
      expect(scan?.notScanned).toBeUndefined();
      expect(kinds).toContain('anthropic-key');
      expect(kinds).not.toContain('jwt');
      await expectIdle();
    } finally {
      renameSync(`${unreadable}.aside`, unreadable);
      utimesSync(outputs, atime, mtime);
    }
  });
});

describe('a journal that changes while an output cannot be read', () => {
  const grow = (): void => {
    appendFileSync(journal, jsonl([{ ts: FREEHAND_T0 + 9, turn: 2, kind: 'user', text: `use ${githubToken(3)}`, images: 0 }]));
    bumpMtime(journal);
  };
  // The rows lack the text of the output, and so do the findings.
  const loadedInPart = { scan: { found: 2, notScanned: true }, kinds: ['anthropic-key', 'github-token'] };
  const allFound = { scan: { found: 3 }, kinds: ['anthropic-key', 'github-token', 'github-token'] };
  const loadPass = { reindexed: 1, failed: 0, changed: true };

  /** The first pass leaves the load to the next ones, but the session must not look clean meanwhile. */
  async function restartInPart(): Promise<void> {
    server = await startServer(server);
    await server.reindex();
    expect((await shown()).scan?.notScanned).toBe(true);
    await settle(server);
    await scanAll(server);
  }

  it.skipIf(!chmodStopsReads).each([
    ['in a running app', async (): Promise<void> => {}],
    ['before a restart', async (): Promise<void> => void (server = await startServer(server))],
    ['after a scan that missed its text', async (): Promise<void> => {
      await forgetScan();
      await restart();
      expect(await shown()).toEqual(partlyFound);
    }],
  ])('is loaded but not shown as scanned until the output can be read (%s)', async (_, prepare) => {
    lock(unreadable);
    await prepare();
    grow();
    expect(await passOf(server)).toEqual({ reindexed: 1, failed: 0 });
    expect((await shown()).scan?.notScanned).toBe(true);
    await scanAll(server);
    expect(await shown()).toEqual(loadedInPart);
    await expectIdle();

    unlock();
    expect(await nextPass()).toEqual(loadPass);
    expect(await shown()).toEqual(allFound);
    await expectIdle();
  });

  it.skipIf(!chmodStopsReads).each([
    'before it is readable', 'after it is readable',
  ])('is not shown as scanned after a restart either (%s)', async (when) => {
    lock(unreadable);
    grow();
    expect(await nextPass()).toEqual(loadPass);
    if (when === 'before it is readable') {
      await restartInPart();
      expect(await shown()).toEqual(loadedInPart);
      await expectIdle();
      unlock();
      expect(await nextPass()).toEqual(loadPass);
    } else {
      unlock();
      await restartInPart();
    }
    expect(await shown()).toEqual(allFound);
    await expectIdle();
  });

  it.skipIf(!folderStopsReads)('is loaded again after a delay, not in every pass, when a read fails although access is granted', async () => {
    await whileReadFails(unreadable, async (repair) => {
      grow();
      for (let i = 0; i < 2; i++) {
        expect(await nextPass()).toEqual(loadPass);
        expect(await shown()).toEqual(loadedInPart);
        for (let n = 0; n < 2; n++) expect(await nextPass()).toEqual(idlePass);
        expect(server.hasUnscannedFiles()).toBe(false);
        server.expireFailedLoadBackoffForTests();
      }
      repair();
      expect(await nextPass()).toEqual(loadPass);
      expect(await shown()).toEqual(allFound);
      await expectIdle();
    });
  });
});

it.skipIf(!chmodStopsReads)('a scan that can read one of two outputs adds its findings and waits for the other', async () => {
  await forgetScan();
  await rows('DELETE FROM secret_findings');
  lock(unreadable);
  lock(outputs);
  await restart();
  expect(await shown()).toEqual({ scan: { found: 0, notScanned: true }, kinds: [] });
  await expectIdle();
  unlock();
  lock(unreadable);
  expect(await nextPass()).toEqual(scanPass);
  expect(await shown()).toEqual({ scan: { found: 1, notScanned: true }, kinds: ['anthropic-key'] });
  await expectIdle();
  unlock();
  expect(await nextPass()).toEqual(scanPass);
  expect(await shown()).toEqual(bothFound);
});
