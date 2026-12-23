import type {
  CheckedPackage,
  ExtensionCheck,
  ExtensionsResponse,
  InstalledMcpServer,
  ProjectRef,
  SkillsResponse,
} from '@claudescope/shared';
import { securityChecks } from '../../../settings.js';
import { collectExtensions } from '../config.js';
import { localProjects } from '../../projects/local.js';
import { collectSkills } from '../skills.js';
import { mcpPackageOf, packageKey } from './mcp-package.js';
import { ChecksTurnedOff, queryOsvMalware, toAdvisories } from './osv.js';
import { annotateSkills, refreshSkillAudits } from './skill-audits.js';
import { readCheckStore, writeCheckStore, type CheckStore } from './store.js';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

const RETRY_GAP_MS = 60_000;

const UNLISTED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const wholePackage = (p: CheckedPackage): CheckedPackage => ({ ecosystem: p.ecosystem, name: p.name });

function checkOf(server: InstalledMcpServer, store: CheckStore): ExtensionCheck {
  const parsed = mcpPackageOf(server);
  if ('reason' in parsed) return { state: 'uncheckable', reason: parsed.reason };
  const pkg = parsed.package;
  // Malware in any release is a reason to look, so the package is asked about as a whole too.
  const anyRelease = store.get(packageKey(wholePackage(pkg)));
  const thisRelease = pkg.version ? store.get(packageKey(pkg)) : undefined;
  // A release answer older than the package answer cannot say the flagged release is another one.
  if (!anyRelease || (pkg.version && (!thisRelease || thisRelease.checkedAt < anyRelease.checkedAt))) {
    return { state: 'pending', source: 'osv', package: pkg };
  }
  const exact = (thisRelease?.findings.length ?? 0) > 0;
  const findings = exact ? thisRelease!.findings : anyRelease.findings;
  // Never newer than the release answer, by the rule above.
  const { checkedAt } = anyRelease;
  if (findings.length === 0) return { state: 'clear', source: 'osv', package: pkg, checkedAt };
  return {
    state: 'flagged',
    source: 'osv',
    package: pkg,
    match: exact ? 'version' : 'package',
    advisories: toAdvisories(findings),
    checkedAt,
  };
}

export function withSecurityChecks(res: ExtensionsResponse): ExtensionsResponse {
  if (!securityChecks()) return { ...res, securityChecks: false };
  const store = readCheckStore();
  const agents = res.agents.map((a) => ({
    ...a,
    mcpServers: a.mcpServers?.map((s) => ({ ...s, check: checkOf(s, store) })) ?? null,
  }));
  // A server added since the last pass would otherwise wait for the hourly timer. Never awaited.
  if (agents.some((a) => a.mcpServers?.some((s) => s.check.state === 'pending'))) requestSecurityRefresh();
  return { securityChecks: true, agents };
}

export async function withSkillSecurityChecks(
  res: SkillsResponse,
  projects: () => Promise<ProjectRef[]>,
): Promise<SkillsResponse> {
  if (!securityChecks()) return { ...res, securityChecks: false };
  const annotated = annotateSkills(res, await projects());
  if (annotated.pending) requestSecurityRefresh();
  return annotated.res;
}

let lastRequestAt = 0;

function requestSecurityRefresh(now: number = Date.now()): void {
  // The page polls while a row is pending; an unreachable OSV must not be retried on every poll.
  if (now >= lastRequestAt && now - lastRequestAt < RETRY_GAP_MS) return;
  lastRequestAt = now;
  refreshSecurityChecks().catch(() => {});
}

function listedPackages(res: ExtensionsResponse): Map<string, CheckedPackage> {
  const out = new Map<string, CheckedPackage>();
  for (const agent of res.agents) {
    for (const server of agent.mcpServers ?? []) {
      const parsed = mcpPackageOf(server);
      if (!('package' in parsed)) continue;
      const whole = wholePackage(parsed.package);
      out.set(packageKey(whole), whole);
      if (parsed.package.version) out.set(packageKey(parsed.package), parsed.package);
    }
  }
  return out;
}

export interface SecurityRefreshResult {
  packages: number;
  queried: number;
  flagged: number;
  skills: number;
  skillsFlagged: number;
}

type PackageRefreshResult = Pick<SecurityRefreshResult, 'packages' | 'queried' | 'flagged'>;

// One run per source at a time. They are kept apart so that a slow skills pass does not make a
// newly added MCP server wait for it.
let packagesInFlight: Promise<PackageRefreshResult | null> | null = null;
let skillsInFlight: ReturnType<typeof refreshSkillAudits> | null = null;

async function runRefresh(now: number): Promise<SecurityRefreshResult | null> {
  if (!securityChecks()) return null;
  // Both are claimed before the first await, so calls made together share one run of each.
  packagesInFlight ??= localProjects()
    .then((projects) => refreshPackages(projects, now))
    .finally(() => {
      packagesInFlight = null;
    });
  skillsInFlight ??= Promise.all([collectSkills(), localProjects()])
    .then(([listed, projects]) => refreshSkillAudits(listed, projects, now))
    .finally(() => {
      skillsInFlight = null;
    });
  const [packages, skills] = await Promise.allSettled([packagesInFlight, skillsInFlight]);
  if (packages.status === 'rejected') throw packages.reason;
  if (skills.status === 'rejected') throw skills.reason;
  if (!packages.value || !skills.value) return null;
  return { ...packages.value, skills: skills.value.skills, skillsFlagged: skills.value.flagged };
}

async function refreshPackages(projects: ProjectRef[], now: number): Promise<PackageRefreshResult | null> {
  const wanted = listedPackages(collectExtensions(projects));
  const store = readCheckStore();
  const next: CheckStore = new Map();
  // The list can be short for a moment (index not built yet, a config half-written), and a
  // stored flag must survive that. An entry nobody lists is dropped once it is a week old.
  for (const [key, have] of store) {
    const age = now - Date.parse(have.checkedAt);
    if (!wanted.has(key) && age >= 0 && age < UNLISTED_KEEP_MS) next.set(key, have);
  }
  const fresh = (have: { checkedAt: string } | undefined): boolean => {
    const age = have ? now - Date.parse(have.checkedAt) : Infinity;
    return age >= 0 && age < MAX_AGE_MS;
  };
  const stale: [string, CheckedPackage][] = [];
  for (const [key, pkg] of wanted) {
    const have = store.get(key);
    if (have) next.set(key, have);
    const whole = store.get(packageKey(wholePackage(pkg)));
    // A release is asked about together with its package, so the two answers describe one moment.
    if (!fresh(have) || !fresh(whole) || have!.checkedAt < whole!.checkedAt) stale.push([key, pkg]);
  }

  if (stale.length > 0) {
    let findings: Awaited<ReturnType<typeof queryOsvMalware>>;
    try {
      // Switching the setting off stops the requests still to come.
      findings = await queryOsvMalware(stale.map(([, pkg]) => pkg), securityChecks);
    } catch (err) {
      if (err instanceof ChecksTurnedOff) return null;
      throw err;
    }
    if (!securityChecks()) return null;
    const checkedAt = new Date(now).toISOString();
    stale.forEach(([key], i) => next.set(key, { checkedAt, findings: findings[i]! }));
  }
  if (stale.length > 0 || next.size !== store.size) writeCheckStore(next);

  return {
    packages: new Set([...wanted.values()].map((p) => packageKey(wholePackage(p)))).size,
    queried: stale.length,
    flagged: new Set(
      [...next].filter(([, v]) => v.findings.length > 0).map(([key]) => key.slice(0, key.lastIndexOf('@'))),
    ).size,
  };
}

/** Looks up packages with no answer newer than a day. Sends package names and pinned versions only. */
export function refreshSecurityChecks(now: number = Date.now()): Promise<SecurityRefreshResult | null> {
  return runRefresh(now);
}
