import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { jsonl } from '../helpers.js';

// Fixed strings, so project ids and hashes are the same on every machine.
export const ACME = '/golden/acme';
export const BETA = '/golden/beta';

export const LOCAL_MACHINE = '10000000-0000-4000-8000-000000000001';
export const REMOTE_MACHINE = '20000000-0000-4000-8000-000000000002';

export const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

export type Clock = (sec: number) => string;

export function clock(start: string): Clock {
  const t0 = Date.parse(start);
  if (Number.isNaN(t0)) throw new Error(`bad start: ${start}`);
  return (sec) => new Date(t0 + sec * 1000).toISOString();
}

export function put(path: string, content: string | object): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  return path;
}

export const putLines = (path: string, rows: unknown[]): string => put(path, jsonl(rows));

export function envDir(name: string): string {
  const dir = process.env[name];
  if (!dir) throw new Error(`${name} is not sandboxed`);
  return dir;
}

export const sandboxHome = (): string => dirname(envDir('CLAUDESCOPE_HOME'));
export const inHome = (...segments: string[]): string => join(sandboxHome(), ...segments);
export const atlasDir = (): string => inHome('src', 'atlas');
