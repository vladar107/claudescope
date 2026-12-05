/**
 * The local identity on a filesystem without hard links: creation links a
 * staged file into place, and when the link is refused (EPERM, ENOTSUP,
 * EXDEV) it must still create the identity exactly once instead of failing
 * every start.
 */

import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    linkSync: vi.fn(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    }),
  };
});

const work = mkdtempSync(join(tmpdir(), 'claudescope-identity-'));
process.env.CLAUDESCOPE_HOME = join(work, 'home');

const { loadMachineIdentity } = await import('../src/machine.js');

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('local identity without hard links', () => {
  it('is created once, owner-only, with no staged file left behind', () => {
    const dir = join(work, 'state');
    const path = join(dir, 'machine.json');
    const created = loadMachineIdentity(path);
    expect(JSON.parse(readFileSync(path, 'utf8')).id).toBe(created.id);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(['machine.json']);
    expect(loadMachineIdentity(path)).toEqual(created);
  });
});
