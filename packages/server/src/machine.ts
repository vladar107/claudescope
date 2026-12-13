import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  linkSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { MACHINE_IDENTITY_PATH, STATE_FILE_MODE, ensureStateDir } from './config.js';
import { MAX_MACHINE_NAME, machineName } from './settings.js';

const MACHINE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const MAX_MIRROR_MACHINE_FILE = 16384;

const MAX_MIRROR_HOME = 1024;

export function isMachineId(v: unknown): v is string {
  return typeof v === 'string' && MACHINE_ID_PATTERN.test(v);
}

export interface MachineIdentity {
  id: string;
  installNonce: string;
  createdAt: string;
}

export interface LocalMachine {
  id: string;
  name: string;
  installNonce: string;
}

export interface MirrorMachine {
  id: string;
  name: string;
  home?: string;
}

export function mirrorHome(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > MAX_MIRROR_HOME) return undefined;
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(v) || /\p{Cc}/u.test(v)) return undefined;
  return v;
}

function parseIdentity(raw: string): MachineIdentity | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (!isMachineId(o.id) || typeof o.installNonce !== 'string' || o.installNonce === '') return null;
  return {
    id: o.id,
    installNonce: o.installNonce,
    createdAt: typeof o.createdAt === 'string' ? o.createdAt : '',
  };
}

function newIdentity(): MachineIdentity {
  return {
    id: randomUUID(),
    installNonce: randomBytes(16).toString('hex'),
    createdAt: new Date().toISOString(),
  };
}

const serializeIdentity = (identity: MachineIdentity): string => `${JSON.stringify(identity, null, 2)}\n`;

function stageIdentity(path: string, identity: MachineIdentity): string {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, serializeIdentity(identity), { mode: STATE_FILE_MODE });
  return tmp;
}

export function loadMachineIdentity(path: string = MACHINE_IDENTITY_PATH): MachineIdentity {
  let raw: string | null = null;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  if (raw !== null) {
    const existing = parseIdentity(raw);
    if (existing) {
      try {
        if ((statSync(path).mode & 0o777) !== STATE_FILE_MODE) chmodSync(path, STATE_FILE_MODE);
      } catch {}
      return existing;
    }
    const backup = `${path}.bak`;
    copyFileSync(path, backup);
    chmodSync(backup, STATE_FILE_MODE);
    const identity = newIdentity();
    renameSync(stageIdentity(path, identity), path);
    console.warn(
      `claudescope: ${path} held no valid machine identity; saved it to ${backup} and created machine id ${identity.id}`,
    );
    return identity;
  }

  ensureStateDir(dirname(path));
  const identity = newIdentity();
  const tmp = stageIdentity(path, identity);
  try {
    linkSync(tmp, path);
    return identity;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return loadMachineIdentity(path);
    try {
      writeFileSync(path, serializeIdentity(identity), { flag: 'wx', mode: STATE_FILE_MODE });
      return identity;
    } catch (createErr) {
      if ((createErr as NodeJS.ErrnoException).code !== 'EEXIST') throw createErr;
      return loadMachineIdentity(path);
    }
  } finally {
    unlinkSync(tmp);
  }
}

let cachedIdentity: MachineIdentity | null = null;

export function localMachine(): LocalMachine {
  cachedIdentity ??= loadMachineIdentity();
  return { id: cachedIdentity.id, name: machineName(), installNonce: cachedIdentity.installNonce };
}

export function resetLocalMachineForTests(): void {
  cachedIdentity = null;
}

export function readMirrorMachine(machineDir: string, dirName: string): MirrorMachine | null {
  const path = join(machineDir, 'machine.json');
  let parsed: unknown;
  try {
    if (statSync(path).size > MAX_MIRROR_MACHINE_FILE) return null;
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (!isMachineId(o.id) || o.id !== dirName) return null;
  const name =
    typeof o.name === 'string' ? o.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, MAX_MACHINE_NAME) : '';
  const home = mirrorHome(o.home);
  return home === undefined ? { id: o.id, name: name || o.id } : { id: o.id, name: name || o.id, home };
}
