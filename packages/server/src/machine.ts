/**
 * Machine identity: which machine a transcript was recorded on.
 *
 * The local machine's id lives in `~/.claudescope/machine.json`, created once
 * and kept for the life of the install: every file and session the index
 * holds is tagged with it, and other machines file this one's transcripts
 * under `mirror/<id>/`. Its display name is the `machineName` setting, so a
 * rename never touches the identity.
 *
 * Other machines describe themselves in `mirror/<id>/machine.json` as
 * `{ id, name, home? }`. That input is untrusted (it arrives through sync), so
 * {@link readMirrorMachine} accepts it only when the id is a well-formed id
 * equal to its directory name, and drops a home that {@link mirrorHome} rejects.
 */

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

/** A canonical lowercase UUID. Also what makes an id safe as a directory name. */
const MACHINE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A mirror `machine.json` larger than this is not read. Fits a maximal name and home, both fully escaped. */
const MAX_MIRROR_MACHINE_FILE = 16384;

/** Longest home dir a mirror `machine.json` may carry, in UTF-16 code units. */
const MAX_MIRROR_HOME = 1024;

export function isMachineId(v: unknown): v is string {
  return typeof v === 'string' && MACHINE_ID_PATTERN.test(v);
}

/** The content of the local `machine.json`. */
export interface MachineIdentity {
  id: string;
  /** Random per install; distinguishes two installs that cloned one state dir. */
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
  /** The machine's home dir, when it sent a usable one: what its project paths are matched under. */
  home?: string;
}

/**
 * A remote machine's home dir if it is usable: an absolute POSIX (`/…`) or
 * Windows (`X:\…`, `X:/…`) path of at most {@link MAX_MIRROR_HOME} code
 * units with no control characters. Anything else is undefined.
 */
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

/** Staged next to the target so the final link/rename is atomic. */
function stageIdentity(path: string, identity: MachineIdentity): string {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, serializeIdentity(identity), { mode: STATE_FILE_MODE });
  return tmp;
}

/**
 * Read the identity at `path`, creating it when absent.
 *
 * Creation links a fully written temp file into place, which fails if the file
 * appeared meanwhile, so two processes starting together (the daemon and a
 * CLI) settle on one id instead of each keeping its own.
 *
 * A file that parses to no valid identity (hand-edited, or truncated by
 * something other than this writer) is copied to `machine.json.bak` and
 * replaced with a new identity: the old id cannot be recovered from it, and
 * the index cannot tag files without one. Any other read error is thrown, so
 * an identity that exists but cannot be read right now is never replaced.
 */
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
      } catch {
        /* best-effort, as in ensureStateDir */
      }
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
    // Another process created it first: its id wins.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return loadMachineIdentity(path);
    // No hard links on this filesystem (EPERM, ENOTSUP, ...): an exclusive
    // create still lets only one process win.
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

/**
 * The local machine: its persistent id and install nonce (read once per
 * process) and its current name (the `machineName` setting, resolved per call).
 */
export function localMachine(): LocalMachine {
  cachedIdentity ??= loadMachineIdentity();
  return { id: cachedIdentity.id, name: machineName(), installNonce: cachedIdentity.installNonce };
}

/** Test seam: forget the identity read by {@link localMachine}. */
export function resetLocalMachineForTests(): void {
  cachedIdentity = null;
}

/**
 * Read `<machineDir>/machine.json` for the mirror dir named `dirName`. Returns
 * null when the file is missing, unreadable, oversized, malformed, or names an
 * id other than `dirName`. Control, format, and line/paragraph separator
 * characters are stripped from the name, and a name that ends up empty falls
 * back to the id. An unusable home is left out; the machine stays valid.
 */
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
