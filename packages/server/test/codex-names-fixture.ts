import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { jsonl } from './helpers.js';

/** Codex keeps the names of all sessions in one file beside the folder of the rollouts. */
export const namesFile = (sessionsDir: string): string => join(dirname(sessionsDir), 'session_index.jsonl');

export const nameLine = (id: string, thread_name: string): object => ({ id, thread_name, updated_at: '2026-07-20T09:00:00.000000Z' });

/** As Codex does it: a line for each change, at the end. */
export function addNames(sessionsDir: string, ...names: [id: string, name: string][]): void {
  mkdirSync(dirname(sessionsDir), { recursive: true });
  appendFileSync(namesFile(sessionsDir), jsonl(names.map(([id, name]) => nameLine(id, name))));
}

export function removeNames(sessionsDir: string, id: string): void {
  const lines = readFileSync(namesFile(sessionsDir), 'utf8').split('\n');
  writeFileSync(namesFile(sessionsDir), lines.filter((l) => !l.includes(id)).join('\n'));
}
