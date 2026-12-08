/**
 * Sync push to pull round trip: what one machine uploads, another machine's
 * download rebuilds into a mirror that indexes like the source.
 *
 * The second machine is this process after the push: a fresh machine
 * identity (the indexer skips the mirror dir of its own id) and empty local
 * roots, so whatever indexes after the pull comes from the mirror alone.
 * That switch is why this test has a file of its own.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SYNCED_AGENTS, rows, type SyncedAgent } from './mirror-fixture.js';
import { uploadHarness, writeMatrix } from './sync-upload-fixture.js';

const { box, keys, machineId, newBucket } = await uploadHarness({
  prefix: 'claudescope-upload-roundtrip-',
  passphrase: 'roundtrip passphrase',
});

const { reindex } = await import('../src/data/index.js');
const { loadSessionData } = await import('../src/data/session-loader.js');
const { localMachine, resetLocalMachineForTests } = await import('../src/machine.js');
const { MACHINE_IDENTITY_PATH, MIRROR_DIR } = await import('../src/config.js');
const { pullAll } = await import('../src/sync/download.js');

const matrix = writeMatrix(box);

beforeAll(async () => {
  await reindex();
});

describe('a mirror rebuilt from the bucket on another machine', () => {
  it('indexes opted sessions as the source does (cwd, tokens, subagents) and nothing never-opted', async () => {
    const bucket = await newBucket();
    await bucket.push(SYNCED_AGENTS.map((a) => matrix.get(a)!.opted.cwd));

    const sessionRow = async (id: string) =>
      (await rows(`SELECT * EXCLUDE (machine_id) FROM sessions WHERE id = '${id}'`))[0];
    const native = new Map<SyncedAgent, { row: unknown; data: unknown }>();
    for (const agent of SYNCED_AGENTS) {
      const { id } = matrix.get(agent)!.opted;
      native.set(agent, { row: await sessionRow(id), data: await loadSessionData(id) });
    }

    const source = machineId;
    rmSync(MACHINE_IDENTITY_PATH);
    resetLocalMachineForTests();
    const here = localMachine().id;
    expect(here).not.toBe(source);
    const envOf: Record<SyncedAgent, string> = {
      'claude-code': 'CLAUDE_PROJECTS_DIR',
      codex: 'CODEX_SESSIONS_DIR',
      junie: 'JUNIE_SESSIONS_DIR',
      pi: 'PI_SESSIONS_DIR',
      copilot: 'COPILOT_SESSIONS_DIR',
      grok: 'GROK_SESSIONS_DIR',
      antigravity: 'ANTIGRAVITY_CLI_DIR',
      freehand: 'FREEHAND_SESSIONS_DIR',
    };
    for (const agent of SYNCED_AGENTS) process.env[envOf[agent]] = join(box.work, 'second-machine', agent);

    const pulled = await pullAll({ client: bucket.client, keys, localMachineId: here });

    expect(pulled.status).toBe('done');
    if (pulled.status !== 'done') return;
    expect(pulled.machines.find((r) => r.machineId === source)).toMatchObject({ status: 'updated' });
    await reindex();

    const sessions = await rows(
      `SELECT id, connector_id, cwd, machine_id FROM sessions WHERE machine_id = '${source}'`,
    );
    expect(sessions.map((r) => String(r.id)).sort()).toEqual(SYNCED_AGENTS.map((a) => matrix.get(a)!.opted.id).sort());
    for (const agent of SYNCED_AGENTS) {
      const { opted } = matrix.get(agent)!;
      expect(await sessionRow(opted.id), agent).toEqual(native.get(agent)!.row);
      expect((await sessionRow(opted.id)) as Record<string, unknown>).toMatchObject({ cwd: opted.cwd });
      const data = await loadSessionData(opted.id);
      expect(data, agent).toEqual(native.get(agent)!.data);
      if (['claude-code', 'codex', 'pi', 'grok'].includes(agent)) {
        expect(data.subagents.length, agent).toBeGreaterThan(0);
      }
    }

    const mirrorText = (dir: string): string =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => readFileSync(join(e.parentPath, e.name), 'latin1'))
        .join('\n');
    const text = mirrorText(join(MIRROR_DIR, source));
    for (const agent of SYNCED_AGENTS) {
      const { never } = matrix.get(agent)!;
      for (const needle of [never.prompt, never.id, never.cwd]) expect(text).not.toContain(needle);
      expect(await rows(`SELECT id FROM sessions WHERE id = '${never.id}' OR cwd = '${never.cwd}'`)).toEqual([]);
    }
  });
});
