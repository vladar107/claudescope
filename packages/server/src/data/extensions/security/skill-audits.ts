import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { ExtensionCheck, InstalledSkill, ProjectRef, SkillAudit, SkillsResponse } from '@claudescope/shared';
import { SKILL_AUDITS_PATH, STATE_FILE_MODE, ensureStateDir } from '../../../config.js';
import { securityChecks } from '../../../settings.js';
import { resolveReal } from '../../../connectors/skill-md.js';
import { contractHome } from '../../../util/paths.js';
import { ChecksTurnedOff } from './osv.js';
import { globalSkillLock, projectSkillLock, skillFolderName, type LockedSkill } from './skills-lock.js';
import {
  GITHUB_SOURCE,
  HostUnreachable,
  HttpStatusError,
  SKILL_SLUG,
  fetchSkillAudits,
  isPublicRepo,
  skillPageUrl,
} from './skills-sh.js';

const SCHEMA_VERSION = 1;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const UNLISTED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const STATUSES = new Set(['pass', 'warn', 'fail']);

interface StoredRepo {
  checkedAt: string;
  isPublic: boolean;
}

interface StoredAudit {
  checkedAt: string;
  /** null: skills.sh holds no audit for the skill. */
  audits: SkillAudit[] | null;
}

interface AuditStore {
  repos: Map<string, StoredRepo>;
  skills: Map<string, StoredAudit>;
}

let cached: { mtime: number; store: AuditStore } | null = null;

const validDate = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));

function parseStore(raw: string): AuditStore {
  const store: AuditStore = { repos: new Map(), skills: new Map() };
  const parsed = JSON.parse(raw) as { schemaVersion?: unknown; repos?: unknown; skills?: unknown } | null;
  if (parsed?.schemaVersion !== SCHEMA_VERSION) return store;
  for (const [key, value] of Object.entries((parsed.repos ?? {}) as Record<string, unknown>)) {
    const v = value as { checkedAt?: unknown; isPublic?: unknown } | null;
    if (validDate(v?.checkedAt) && typeof v.isPublic === 'boolean') {
      store.repos.set(key, { checkedAt: v.checkedAt, isPublic: v.isPublic });
    }
  }
  for (const [key, value] of Object.entries((parsed.skills ?? {}) as Record<string, unknown>)) {
    const v = value as { checkedAt?: unknown; audits?: unknown } | null;
    if (!validDate(v?.checkedAt)) continue;
    if (v.audits === null) {
      store.skills.set(key, { checkedAt: v.checkedAt, audits: null });
      continue;
    }
    // An entry with a verdict that no longer parses must not read as a pass.
    if (
      Array.isArray(v.audits) &&
      v.audits.length > 0 &&
      v.audits.every((a) => typeof a?.provider === 'string' && a.provider && STATUSES.has(a?.status))
    ) {
      store.skills.set(key, { checkedAt: v.checkedAt, audits: v.audits as SkillAudit[] });
    }
  }
  return store;
}

function readStore(): AuditStore {
  let mtime = -1;
  try {
    mtime = statSync(SKILL_AUDITS_PATH).mtimeMs;
  } catch {
    mtime = -1;
  }
  if (cached && cached.mtime === mtime) return cached.store;
  let store: AuditStore = { repos: new Map(), skills: new Map() };
  if (mtime !== -1) {
    try {
      store = parseStore(readFileSync(SKILL_AUDITS_PATH, 'utf8'));
    } catch {
      store = { repos: new Map(), skills: new Map() };
    }
  }
  cached = { mtime, store };
  return store;
}

function writeStore(store: AuditStore): void {
  const dir = dirname(SKILL_AUDITS_PATH);
  ensureStateDir(dir);
  const sorted = <T>(m: Map<string, T>) => Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)));
  const tmp = join(dir, `.skill-audits.${process.pid}.tmp`);
  const body = { schemaVersion: SCHEMA_VERSION, repos: sorted(store.repos), skills: sorted(store.skills) };
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: STATE_FILE_MODE });
  renameSync(tmp, SKILL_AUDITS_PATH);
  cached = null;
}

const auditKey = (lock: LockedSkill): string => `${lock.source}/${lock.slug}`;

const lookedUp = (lock: LockedSkill): boolean =>
  lock.sourceType === 'github' && GITHUB_SOURCE.test(lock.source) && SKILL_SLUG.test(lock.slug);

const skillDirOf = (skill: InstalledSkill): string => skill.realPath ?? skill.sourcePath;

function listedSkills(res: SkillsResponse): InstalledSkill[] {
  return res.agents.flatMap((a) => [...a.skills, ...a.projects.flatMap((p) => p.skills)]);
}

/** Lock entries by the contracted real path of the skill dir they describe. */
function lockedSkills(projects: ProjectRef[]): Map<string, LockedSkill> {
  const out = new Map<string, LockedSkill>();
  for (const p of projects) {
    try {
      const root = resolveReal(p.cwd);
      for (const lock of projectSkillLock(p.cwd)) {
        // A repository names the source of its own skills only, not of a dir it links to elsewhere.
        const rel = relative(root, lock.dir);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) out.set(contractHome(lock.dir), lock);
      }
    } catch {
      /* an unreadable lock leaves its skills without a source */
    }
  }
  try {
    for (const lock of globalSkillLock()) out.set(contractHome(lock.dir), lock);
  } catch {
    /* same */
  }
  return out;
}

/**
 * Where a skill came from: the CLI's lock entry for its directory, else the GitHub repository of
 * the marketplace its plugin was installed from.
 */
function sourceOf(skill: InstalledSkill, locks: Map<string, LockedSkill>): LockedSkill | undefined {
  const lock = locks.get(skillDirOf(skill));
  if (lock) return lock;
  const repo = skill.plugin?.repo;
  if (!repo) return undefined;
  // A plugin skill is listed as `plugin:skill`; the repository knows it by the skill's own name.
  const slug = skillFolderName(skill.name.slice(skill.name.lastIndexOf(':') + 1));
  return { dir: skillDirOf(skill), source: repo, sourceType: 'github', slug };
}

function checkOf(skill: InstalledSkill, locks: Map<string, LockedSkill>, store: AuditStore): ExtensionCheck {
  const lock = sourceOf(skill, locks);
  if (!lock) return { state: 'uncheckable', reason: 'no-source' };
  if (!lookedUp(lock)) return { state: 'uncheckable', reason: 'unsupported-source' };
  const base = { source: 'skills.sh' as const, skill: { source: lock.source, slug: lock.slug } };
  const repo = store.repos.get(lock.source);
  if (!repo) return { state: 'pending', ...base };
  if (!repo.isPublic) return { state: 'uncheckable', reason: 'private-source', ...base, checkedAt: repo.checkedAt };
  const stored = store.skills.get(auditKey(lock));
  if (!stored) return { state: 'pending', ...base };
  const url = skillPageUrl(lock.source, lock.slug);
  if (stored.audits === null) {
    return { state: 'uncheckable', reason: 'no-audit', ...base, url, checkedAt: stored.checkedAt };
  }
  // One provider failing a skill is often a false alarm; agreement between providers is not.
  const fails = new Set(stored.audits.filter((a) => a.status === 'fail').map((a) => a.provider)).size;
  const severity = fails >= 2 ? 'fail' : stored.audits.some((a) => a.status !== 'pass') ? 'warn' : undefined;
  return {
    state: severity ? 'flagged' : 'clear',
    ...base,
    url,
    audits: stored.audits,
    ...(severity ? { severity } : {}),
    checkedAt: stored.checkedAt,
  };
}

/** Puts a verdict on every skill row. Returns whether any row still waits for one. */
export function annotateSkills(res: SkillsResponse, projects: ProjectRef[]): { res: SkillsResponse; pending: boolean } {
  const locks = lockedSkills(projects);
  const store = readStore();
  let pending = false;
  const withCheck = (skill: InstalledSkill): InstalledSkill => {
    const check = checkOf(skill, locks, store);
    if (check.state === 'pending') pending = true;
    return { ...skill, check };
  };
  const agents = res.agents.map((a) => ({
    ...a,
    skills: a.skills.map(withCheck),
    projects: a.projects.map((p) => ({ ...p, skills: p.skills.map(withCheck) })),
  }));
  return { res: { ...res, agents, securityChecks: true }, pending };
}

export interface SkillAuditRefreshResult {
  skills: number;
  queried: number;
  flagged: number;
}

/** Asks skills.sh about lock-file skills from public GitHub repositories with no answer newer than a day. */
export async function refreshSkillAudits(
  listed: SkillsResponse,
  projects: ProjectRef[],
  now: number,
): Promise<SkillAuditRefreshResult | null> {
  if (!securityChecks()) return null;
  // Only a skill some agent lists is asked about: a lock file can name any number of others.
  const locks = lockedSkills(projects);
  const wanted = new Map<string, LockedSkill>();
  for (const skill of listedSkills(listed)) {
    const source = sourceOf(skill, locks);
    if (source && lookedUp(source)) wanted.set(auditKey(source), source);
  }
  const store = readStore();
  const fresh = (have: { checkedAt: string } | undefined, maxAge: number): boolean => {
    const age = have ? now - Date.parse(have.checkedAt) : Infinity;
    return age >= 0 && age < maxAge;
  };
  const wantedRepos = new Set([...wanted.values()].map((l) => l.source));
  const next: AuditStore = { repos: new Map(), skills: new Map() };
  // A lock file can be missing for a moment; an answer nobody lists is kept for a week.
  for (const [key, have] of store.repos) {
    if (wantedRepos.has(key) || fresh(have, UNLISTED_KEEP_MS)) next.repos.set(key, have);
  }
  for (const [key, have] of store.skills) {
    if (wanted.has(key) || fresh(have, UNLISTED_KEEP_MS)) next.skills.set(key, have);
  }

  const checkedAt = new Date(now).toISOString();
  let queried = 0;
  let changed = next.repos.size !== store.repos.size || next.skills.size !== store.skills.size;
  if (changed) writeStore(next);
  // One repository or skill failing must not hold back the others' answers, and each answer is
  // saved as it arrives. A host that rate-limits or cannot be reached is not asked again this pass.
  let failure: unknown;
  const attempt = async (ask: () => Promise<void>): Promise<boolean> => {
    try {
      await ask();
      if (securityChecks()) writeStore(next);
      return true;
    } catch (err) {
      if (err instanceof ChecksTurnedOff) throw err;
      failure ??= err;
      const rateLimited = err instanceof HttpStatusError && (err.status === 403 || err.status === 429);
      return !rateLimited && !(err instanceof HostUnreachable);
    }
  };
  try {
    for (const source of wantedRepos) {
      if (fresh(next.repos.get(source), MAX_AGE_MS)) continue;
      const goOn = await attempt(async () => {
        next.repos.set(source, { checkedAt, isPublic: await isPublicRepo(source, securityChecks) });
      });
      if (!goOn) break;
    }
    for (const [key, lock] of wanted) {
      if (!fresh(next.repos.get(lock.source), MAX_AGE_MS) || !next.repos.get(lock.source)!.isPublic) continue;
      if (fresh(next.skills.get(key), MAX_AGE_MS)) continue;
      const goOn = await attempt(async () => {
        const audits = await fetchSkillAudits(lock.source, lock.slug, securityChecks);
        next.skills.set(key, { checkedAt, audits });
        queried++;
      });
      if (!goOn) break;
    }
  } catch (err) {
    if (err instanceof ChecksTurnedOff) return null;
    throw err;
  }
  if (!securityChecks()) return null;
  if (failure) throw failure;

  return {
    skills: wanted.size,
    queried,
    flagged: [...next.skills.values()].filter((v) => v.audits?.some((a) => a.status !== 'pass')).length,
  };
}
