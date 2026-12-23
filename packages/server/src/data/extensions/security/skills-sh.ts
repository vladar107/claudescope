import type { SkillAudit, SkillAuditStatus } from '@claudescope/shared';
import { GITHUB_API_URL, SKILLS_SH_API_URL } from '../../../config.js';
import { ChecksTurnedOff } from './osv.js';

const FETCH_TIMEOUT_MS = 10_000;
const MAX_PROVIDER = 40;
const MAX_SUMMARY = 300;
const MAX_AUDITS = 20;

/** `owner/repo` on github.com: the only source shape that is looked up. */
export const GITHUB_SOURCE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export const SKILL_SLUG = /^[a-z0-9._-]{1,100}$/;

const STATUSES = new Set<SkillAuditStatus>(['pass', 'warn', 'fail']);

export const skillPageUrl = (source: string, slug: string): string => `https://skills.sh/${source}/${slug}`;

/** The service answered, with a status that is not an answer to the question. */
export class HttpStatusError extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
  ) {
    super(`${service} request failed: ${status}`);
  }
}

/** No answer at all: a network error or a timeout. */
export class HostUnreachable extends Error {}

async function get(active: () => boolean, url: string): Promise<Response> {
  if (!active()) throw new ChecksTurnedOff();
  try {
    return await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'claudescope' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new HostUnreachable();
  }
}

/**
 * Whether GitHub serves the repository to an anonymous caller. A private repository's name must
 * not be sent to skills.sh, and GitHub already knows it.
 */
export async function isPublicRepo(source: string, active: () => boolean): Promise<boolean> {
  const res = await get(active, `${GITHUB_API_URL}/repos/${source}`);
  if (res.status === 404) return false;
  if (!res.ok) throw new HttpStatusError('GitHub', res.status);
  const json = (await res.json()) as { private?: unknown } | null;
  if (typeof json?.private !== 'boolean') throw new Error('GitHub answer is malformed');
  return !json.private;
}

const clean = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

/** The providers' verdicts, or null when skills.sh holds no audit. Throws on any other answer. */
export async function fetchSkillAudits(
  source: string,
  slug: string,
  active: () => boolean,
): Promise<SkillAudit[] | null> {
  const res = await get(
    active,
    `${SKILLS_SH_API_URL}/api/v1/skills/audit/${encodeURIComponent(source)}/${encodeURIComponent(slug)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpStatusError('skills.sh', res.status);
  const json = (await res.json()) as { audits?: unknown } | null;
  if (!Array.isArray(json?.audits) || json.audits.length > MAX_AUDITS) {
    throw new Error('skills.sh answer is malformed');
  }
  // No provider has looked at it: the same as no audit, never a pass.
  if (json.audits.length === 0) return null;
  return json.audits.map((raw): SkillAudit => {
    const a = raw as Record<string, unknown> | null;
    const provider = typeof a?.provider === 'string' ? clean(a.provider, MAX_PROVIDER) : '';
    // An entry that cannot be read is not a pass.
    if (!provider || !STATUSES.has(a!.status as SkillAuditStatus)) throw new Error('skills.sh answer is malformed');
    const audit: SkillAudit = { provider, status: a!.status as SkillAuditStatus };
    if (typeof a!.riskLevel === 'string' && /^[A-Za-z]{1,16}$/.test(a!.riskLevel)) audit.riskLevel = a!.riskLevel;
    if (typeof a!.summary === 'string' && clean(a!.summary, MAX_SUMMARY)) audit.summary = clean(a!.summary, MAX_SUMMARY);
    if (typeof a!.auditedAt === 'string' && !Number.isNaN(Date.parse(a!.auditedAt))) {
      audit.auditedAt = new Date(a!.auditedAt).toISOString();
    }
    return audit;
  });
}
