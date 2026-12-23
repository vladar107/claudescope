import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SECURITY_CHECKS_PATH, STATE_FILE_MODE, ensureStateDir } from '../../../config.js';
import { MALWARE_ID, type OsvFinding } from './osv.js';

const SCHEMA_VERSION = 1;

export interface StoredCheck {
  checkedAt: string;
  findings: OsvFinding[];
}

export type CheckStore = Map<string, StoredCheck>;

let cached: { mtime: number; store: CheckStore } | null = null;

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return -1;
  }
}

function parseStore(raw: string): CheckStore {
  const store: CheckStore = new Map();
  const parsed = JSON.parse(raw) as { schemaVersion?: unknown; osv?: unknown } | null;
  if (parsed?.schemaVersion !== SCHEMA_VERSION || !parsed.osv || typeof parsed.osv !== 'object') return store;
  for (const [key, value] of Object.entries(parsed.osv as Record<string, unknown>)) {
    const v = value as { checkedAt?: unknown; findings?: unknown } | null;
    if (typeof v?.checkedAt !== 'string' || Number.isNaN(Date.parse(v.checkedAt)) || !Array.isArray(v.findings)) {
      continue;
    }
    const findings: OsvFinding[] = [];
    for (const f of v.findings as { id?: unknown; summary?: unknown }[]) {
      if (typeof f?.id !== 'string' || !MALWARE_ID.test(f.id)) continue;
      findings.push(typeof f.summary === 'string' ? { id: f.id, summary: f.summary } : { id: f.id });
    }
    // A stored flag whose ids no longer parse must not read as a clean answer.
    if (findings.length === v.findings.length) store.set(key, { checkedAt: v.checkedAt, findings });
  }
  return store;
}

export function readCheckStore(): CheckStore {
  const mtime = mtimeOf(SECURITY_CHECKS_PATH);
  if (cached && cached.mtime === mtime) return cached.store;
  let store: CheckStore = new Map();
  if (mtime !== -1) {
    try {
      store = parseStore(readFileSync(SECURITY_CHECKS_PATH, 'utf8'));
    } catch {
      store = new Map();
    }
  }
  cached = { mtime, store };
  return store;
}

export function writeCheckStore(store: CheckStore): void {
  const dir = dirname(SECURITY_CHECKS_PATH);
  ensureStateDir(dir);
  const tmp = join(dir, `.security-checks.${process.pid}.tmp`);
  const body = { schemaVersion: SCHEMA_VERSION, osv: Object.fromEntries([...store].sort(([a], [b]) => a.localeCompare(b))) };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: STATE_FILE_MODE });
  renameSync(tmp, SECURITY_CHECKS_PATH);
  cached = null;
}
