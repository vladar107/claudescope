import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: vi.fn(),
  spawnSync: vi.fn(() => ({ status: 0 }) as unknown as ReturnType<typeof import('node:child_process').spawnSync>),
}));

vi.mock('../src/update-check.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/update-check.js')>()),
  getLatestVersion: vi.fn(() => Promise.reject(new Error('offline'))),
}));

const work = mkdtempSync(join(tmpdir(), 'claudescope-cli-'));
const home = join(work, 'home');
mkdirSync(home, { recursive: true });
process.env.CLAUDESCOPE_HOME = home;
const DAEMON_FILE = join(home, 'daemon.json');

const cli = await import('../src/cli.js');
const daemon = await import('../src/daemon.js');
const { APP_VERSION } = await import('../src/config.js');

const record = (over: Partial<import('../src/daemon.js').DaemonRecord> = {}) => ({
  pid: 4242,
  port: 4317,
  url: 'http://localhost:4317',
  version: '1.2.3',
  startedAt: '2026-06-15T00:00:00.000Z',
  ...over,
});

const terminateProbe = () =>
  vi.fn(async (): Promise<import('../src/daemon.js').WedgeAction> => ({ kind: 'replace' }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(DAEMON_FILE, { force: true });
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('classifyExisting', () => {
  const alive = () => true;
  const dead = () => false;
  const healthy = async () => true;
  const unhealthy = async () => false;

  it("returns 'none' when there is no record", async () => {
    expect(await daemon.classifyExisting(null, alive, healthy)).toBe('none');
  });

  it("returns 'stale' when the recorded process is gone", async () => {
    expect(await daemon.classifyExisting(record(), dead, healthy)).toBe('stale');
  });

  it("returns 'healthy' when the process is alive and the endpoint responds", async () => {
    expect(await daemon.classifyExisting(record(), alive, healthy)).toBe('healthy');
  });

  it("returns 'wedged' when the process is alive but the endpoint is unresponsive", async () => {
    expect(await daemon.classifyExisting(record(), alive, unhealthy)).toBe('wedged');
  });
});

describe('isAlive', () => {
  it('probes with signal 0 and is true when kill does not throw', () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    expect(daemon.isAlive(4242)).toBe(true);
    expect(kill).toHaveBeenCalledWith(4242, 0);
  });

  it('is false when kill throws (no such process)', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('ESRCH');
    });
    expect(daemon.isAlive(4242)).toBe(false);
  });
});

describe('readDaemon', () => {
  it('parses a valid record', () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    expect(daemon.readDaemon()).toMatchObject({ pid: 4242, port: 4317 });
  });

  it('returns null when the file is absent', () => {
    expect(daemon.readDaemon()).toBeNull();
  });

  it('returns null on corrupt JSON', () => {
    writeFileSync(DAEMON_FILE, '{ not valid json');
    expect(daemon.readDaemon()).toBeNull();
  });
});

describe('isHealthy', () => {
  it('is true on an ok response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));
    expect(await daemon.isHealthy(4317)).toBe(true);
  });

  it('is false on a non-ok response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
    expect(await daemon.isHealthy(4317)).toBe(false);
  });

  it('is false when fetch rejects (server down)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }));
    expect(await daemon.isHealthy(4317)).toBe(false);
  });
});

describe('waitForHealth', () => {
  it('retries until healthy', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: ++calls >= 2 })));
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await daemon.waitForHealth(4317, 5000)).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it('gives up at the deadline', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await daemon.waitForHealth(4317, 300)).toBe(false);
  });
});

describe('waitForExit', () => {
  it('resolves true once the process is gone', async () => {
    let calls = 0;
    vi.spyOn(process, 'kill').mockImplementation(() => {
      if (++calls >= 2) throw new Error('ESRCH');
      return true;
    });
    expect(await daemon.waitForExit(4242, 5000)).toBe(true);
  });

  it('resolves false if the process never exits within the budget', async () => {
    vi.spyOn(process, 'kill').mockReturnValue(true);
    expect(await daemon.waitForExit(4242, 300)).toBe(false);
  });
});

describe('fetchDaemonHealth', () => {
  it('parses the health payload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ status: 'ok', version: '1.2.3', ready: true }),
      })),
    );
    expect(await daemon.fetchDaemonHealth(4317)).toMatchObject({ version: '1.2.3' });
  });

  it('is null on a non-ok response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
    expect(await daemon.fetchDaemonHealth(4317)).toBeNull();
  });

  it('is null when fetch rejects (server down)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }));
    expect(await daemon.fetchDaemonHealth(4317)).toBeNull();
  });

  it('is null on an unparsable body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => {
          throw new Error('invalid json');
        },
      })),
    );
    expect(await daemon.fetchDaemonHealth(4317)).toBeNull();
  });
});

describe('ensureDaemon version healing', () => {
  const probes = (over: Partial<import('../src/daemon.js').DaemonProbes> = {}) => ({
    alive: () => true,
    owns: () => true as boolean | 'unknown',
    healthy: async () => true,
    terminate: terminateProbe(),
    spawn: vi.fn(),
    waitHealthy: async () => true,
    ...over,
  });

  afterEach(() => {
    delete process.env.CLAUDESCOPE_AUTO_RESTART;
  });

  it('adopts a healthy daemon of the same version without touching it', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const p = probes({
      health: async () => ({ status: 'ok' as const, version: '0.0.0-dev' }),
    });
    const d = await daemon.ensureDaemon(() => {}, p);
    expect(d).toMatchObject({ port: 4317, url: 'http://localhost:4317' });
    expect(p.terminate).not.toHaveBeenCalled();
    expect(p.spawn).not.toHaveBeenCalled();
  });

  it('restarts a healthy daemon whose version differs from this CLI', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const p = probes({
      health: async () => ({ status: 'ok' as const, version: '9.9.9' }),
    });
    const d = await daemon.ensureDaemon(() => {}, p);
    expect(p.terminate).toHaveBeenCalledOnce();
    expect(p.spawn).toHaveBeenCalledOnce();
    expect(d.port).toBe(4317);
  });

  it('a skew heal respawns on the daemon’s original port, not the default', async () => {
    writeFileSync(
      DAEMON_FILE,
      JSON.stringify(record({ port: 5000, url: 'http://localhost:5000' })),
    );
    const p = probes({
      health: async () => ({ status: 'ok' as const, version: '9.9.9' }),
    });
    const d = await daemon.ensureDaemon(() => {}, p);
    expect(p.spawn).toHaveBeenCalledWith(5000);
    expect(d).toMatchObject({ port: 5000, url: 'http://localhost:5000' });
  });

  it('CLAUDESCOPE_AUTO_RESTART=0 warns and adopts the skewed daemon', async () => {
    process.env.CLAUDESCOPE_AUTO_RESTART = '0';
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const logs: string[] = [];
    const p = probes({
      health: async () => ({ status: 'ok' as const, version: '9.9.9' }),
    });
    const d = await daemon.ensureDaemon((m) => logs.push(m), p);
    expect(d).toMatchObject({ port: 4317, url: 'http://localhost:4317' });
    expect(p.terminate).not.toHaveBeenCalled();
    expect(p.spawn).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('v9.9.9');
    expect(logs.join('\n')).toContain('claudescope restart');
  });

  it('adopts a skewed daemon when its PID cannot be verified, rather than failing', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const logs: string[] = [];
    const p = probes({
      health: async () => ({ status: 'ok' as const, version: '9.9.9' }),
      terminate: vi.fn(async () => ({ kind: 'refuse' as const, message: 'could not verify pid 4242' })),
    });
    const d = await daemon.ensureDaemon((m) => logs.push(m), p);
    expect(d).toMatchObject({ port: 4317, url: 'http://localhost:4317' });
    expect(p.spawn).not.toHaveBeenCalled();
    expect(existsSync(DAEMON_FILE)).toBe(true);
    expect(logs.join('\n')).toContain('could not verify pid 4242');
  });

  it('a health probe failure (null) is treated as no-skew and adopts', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const p = probes({ health: async () => null });
    const d = await daemon.ensureDaemon(() => {}, p);
    expect(d.port).toBe(4317);
    expect(p.terminate).not.toHaveBeenCalled();
  });
});

describe('wedged-daemon ownership (never SIGTERM a PID we do not own)', () => {
  it('replaces the daemon when the PID is confirmed ours', () => {
    expect(daemon.planWedgeAction(record(), true)).toEqual({ kind: 'replace' });
  });

  it('discards the record — without signalling — when the PID is someone else', () => {
    const action = daemon.planWedgeAction(record(), false);
    expect(action.kind).toBe('discard');
    expect(action.kind !== 'replace' && action.message).toMatch(/PID was reused/i);
  });

  it('refuses to signal when ownership cannot be determined', () => {
    const action = daemon.planWedgeAction(record(), 'unknown');
    expect(action.kind).toBe('refuse');
    expect(action.kind !== 'replace' && action.message).toMatch(/kill 4242/);
  });

  it('never claims a non-daemon process, even one run from a claudescope checkout', () => {
    expect(daemon.daemonOwnsPid(process.pid)).not.toBe(true);
  });

  it('daemonOwnsPid returns unknown for a PID that cannot be inspected', () => {
    expect(daemon.daemonOwnsPid(4_194_304)).toBe('unknown');
  });
});

describe('terminateDaemon ownership gate', () => {
  const killSpy = () =>
    vi.spyOn(process, 'kill').mockImplementation((_pid: number, signal?: string | number) => {
      if (signal === 0) throw new Error('ESRCH');
      return true;
    });
  const sigterms = (kill: ReturnType<typeof killSpy>) =>
    kill.mock.calls.filter(([, signal]) => signal === 'SIGTERM');

  it('discards a recycled record without signalling the process', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const kill = killSpy();
    const action = await daemon.terminateDaemon(record(), () => false);
    expect(action.kind).toBe('discard');
    expect(existsSync(DAEMON_FILE)).toBe(false);
    expect(sigterms(kill)).toEqual([]);
  });

  it('refuses, and keeps the record, when ownership cannot be determined', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const kill = killSpy();
    const action = await daemon.terminateDaemon(record(), () => 'unknown');
    expect(action.kind).toBe('refuse');
    expect(action.kind !== 'replace' && action.message).toMatch(/kill 4242/);
    expect(existsSync(DAEMON_FILE)).toBe(true);
    expect(sigterms(kill)).toEqual([]);
  });

  it('SIGTERMs once and clears the record when the PID is ours', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const kill = killSpy();
    const action = await daemon.terminateDaemon(record(), () => true);
    expect(action.kind).toBe('replace');
    expect(sigterms(kill)).toEqual([[4242, 'SIGTERM']]);
    expect(existsSync(DAEMON_FILE)).toBe(false);
  });
});

describe('daemon.json is written by the process that holds the port', () => {
  it('records the given pid, port and this version', () => {
    daemon.writeDaemonRecord(4317, 999);
    expect(daemon.readDaemon()).toMatchObject({
      pid: 999,
      port: 4317,
      url: 'http://localhost:4317',
      version: APP_VERSION,
    });
  });

  it.skipIf(process.platform === 'win32')('writes it owner-only', () => {
    daemon.writeDaemonRecord(4317, 999);
    expect(statSync(DAEMON_FILE).mode & 0o777).toBe(0o600);
  });

  it('spawnDaemon writes no record — a spawn that loses the port race must not', () => {
    vi.mocked(spawn).mockReturnValue({ pid: 12345, unref: () => {} } as unknown as ChildProcess);
    daemon.spawnDaemon(4317);
    expect(existsSync(DAEMON_FILE)).toBe(false);
    expect(vi.mocked(spawn).mock.calls[0]?.[2]).toMatchObject({
      env: expect.objectContaining({ CLAUDESCOPE_DAEMON: '1' }),
    });
  });
});

describe('ensureDaemon on a wedged record', () => {
  const base = (over: Partial<import('../src/daemon.js').DaemonProbes> = {}) => ({
    alive: () => true,
    owns: () => true as boolean | 'unknown',
    healthy: async () => false,
    health: async () => null,
    terminate: terminateProbe(),
    spawn: vi.fn(),
    waitHealthy: async () => true,
    ...over,
  });

  it('SIGTERMs and respawns when the PID is ours', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const p = base();
    await daemon.ensureDaemon(() => {}, p);
    expect(p.terminate).toHaveBeenCalledOnce();
    expect(p.spawn).toHaveBeenCalledOnce();
  });

  it('spawns WITHOUT signalling when the PID was recycled', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const p = base({ owns: () => false });
    await daemon.ensureDaemon(() => {}, p);
    expect(p.terminate).not.toHaveBeenCalled();
    expect(p.spawn).toHaveBeenCalledOnce();
  });

  it('signals nothing and throws when ownership is unknown', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const p = base({ owns: () => 'unknown' });
    await expect(daemon.ensureDaemon(() => {}, p)).rejects.toThrow(/could not verify/i);
    expect(p.terminate).not.toHaveBeenCalled();
    expect(p.spawn).not.toHaveBeenCalled();
  });
});

describe('parsePort', () => {
  it('defaults when the flag is absent', () => {
    expect(cli.parsePort(undefined, 4317)).toBe(4317);
  });

  it.each(['8080', '1', '65535'])('accepts %s', (v) => {
    expect(cli.parsePort(v, 4317)).toBe(Number(v));
  });

  it.each(['abc', '0', '-1', '99999', '80.5', '', ' '])('rejects %s', (v) => {
    expect(() => cli.parsePort(v, 4317)).toThrow(/between 1 and 65535/);
  });
});

describe('update — offline registry lookup', () => {
  it('prints the friendly notice instead of throwing', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: string) => void logs.push(msg));
    await expect(cli.update(true)).resolves.toBeUndefined();
    expect(logs).toContain('⚠ Could not reach the npm registry to confirm the latest version.');
  });
});

describe('main — live never starts the daemon', () => {
  const runMain = async (...args: string[]) => {
    const originalArgv = process.argv;
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((msg: string) => void errors.push(msg));
    vi.mocked(spawn).mockClear();
    process.argv = [process.execPath, 'cli.js', 'live', ...args];
    try {
      await cli.main();
      return { exitCode: process.exitCode, errors };
    } finally {
      process.argv = originalArgv;
      process.exitCode = undefined;
    }
  };

  it('rejects an invalid --window before contacting the recorded daemon', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { exitCode, errors } = await runMain('--window', '7');
    expect(exitCode).toBe(1);
    expect(errors.join('\n')).toContain('--window must be one of: 5, 15, 60');
    expect(kill).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['no record', false],
    ['a recorded daemon whose process is gone', true],
  ])('exits 3 and spawns nothing with %s', async (_label, recorded) => {
    if (recorded) writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('ECONNREFUSED'))));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw new Error('ESRCH');
    });
    const { exitCode, errors } = await runMain('--json');
    expect(exitCode).toBe(3);
    expect(errors).toEqual(['✗ claudescope is not running (start it with: claudescope start)']);
    expect(spawn).not.toHaveBeenCalled();
    expect(kill.mock.calls.every(([, sig]) => sig === 0)).toBe(true);
    expect(existsSync(DAEMON_FILE)).toBe(recorded);
  });

  it('exits 4, not 3, when the daemon process is alive but does not answer', async () => {
    writeFileSync(DAEMON_FILE, JSON.stringify(record()));
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('ETIMEDOUT'))));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { exitCode, errors } = await runMain('--json');
    expect(exitCode).toBe(4);
    expect(errors).toEqual([
      '✗ claudescope is not responding (it may be busy; if it stays that way: claudescope restart)',
    ]);
    expect(spawn).not.toHaveBeenCalled();
    expect(kill.mock.calls.every(([, sig]) => sig === 0)).toBe(true);
    expect(existsSync(DAEMON_FILE)).toBe(true);
  });
});

describe('main — corrections', () => {
  it('asks for an agent before it starts the daemon', async () => {
    const originalArgv = process.argv;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(spawn).mockClear();
    process.argv = [process.execPath, 'cli.js', 'corrections'];
    try {
      await cli.main();
      expect(process.exitCode).toBe(1);
      expect(error.mock.calls.flat().join()).toContain('usage: claudescope corrections --agent <id>');
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      process.argv = originalArgv;
      process.exitCode = undefined;
    }
  });
});

describe('main — unknown flag', () => {
  it('surfaces as a UsageError rather than a raw parseArgs exception', async () => {
    const originalArgv = process.argv;
    process.argv = [process.execPath, 'cli.js', '--bogus'];
    try {
      await expect(cli.main()).rejects.toBeInstanceOf(cli.UsageError);
    } finally {
      process.argv = originalArgv;
    }
  });
});
