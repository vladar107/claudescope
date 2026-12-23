import type { CheckAdvisory, CheckedPackage } from '@claudescope/shared';
import { OSV_API_URL } from '../../../config.js';

const FETCH_TIMEOUT_MS = 30_000;
const BATCH_SIZE = 500;
const MAX_PAGES = 20;
const MAX_SUMMARY = 200;

// OSSF malicious-packages ids; an ordinary advisory (GHSA, PYSEC, CVE) never raises the badge.
export const MALWARE_ID = /^MAL-\d{4}-\d+$/;

export const advisoryUrl = (id: string): string => `https://osv.dev/vulnerability/${id}`;

export interface OsvFinding {
  id: string;
  summary?: string;
}

interface OsvQuery {
  package: { name: string; ecosystem: string };
  version?: string;
  page_token?: string;
}

export class ChecksTurnedOff extends Error {}

async function osvFetch(active: () => boolean, path: string, body?: unknown): Promise<unknown> {
  if (!active()) throw new ChecksTurnedOff();
  const res = await fetch(`${OSV_API_URL}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'claudescope' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OSV request failed: ${res.status}`);
  return res.json();
}

async function queryBatch(active: () => boolean, queries: OsvQuery[]): Promise<string[][]> {
  const ids: string[][] = queries.map(() => []);
  let open = queries.map((q, index) => ({ q, index }));
  for (let page = 0; open.length > 0; page++) {
    if (page >= MAX_PAGES) throw new Error('OSV answer did not finish paging');
    const json = (await osvFetch(active, '/v1/querybatch', { queries: open.map((o) => o.q) })) as {
      results?: unknown;
    };
    const results = json?.results;
    if (!Array.isArray(results) || results.length !== open.length) {
      throw new Error('OSV answer does not match the query');
    }
    const next: typeof open = [];
    results.forEach((raw, i) => {
      const { q, index } = open[i]!;
      // An entry that cannot be read is not a clean answer.
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || 'error' in raw) throw malformed();
      const r = raw as { vulns?: unknown; next_page_token?: unknown };
      if (r.vulns !== undefined && !Array.isArray(r.vulns)) throw malformed();
      if (r.next_page_token !== undefined && typeof r.next_page_token !== 'string') throw malformed();
      for (const v of r.vulns ?? []) {
        const id = (v as { id?: unknown } | null)?.id;
        if (typeof id !== 'string') throw malformed();
        if (MALWARE_ID.test(id)) ids[index]!.push(id);
      }
      if (r.next_page_token) {
        next.push({ q: { ...q, page_token: r.next_page_token }, index });
      }
    });
    open = next;
  }
  return ids;
}

const malformed = (): Error => new Error('OSV answer is malformed');

async function summaryOf(active: () => boolean, id: string): Promise<string | undefined> {
  try {
    const json = (await osvFetch(active, `/v1/vulns/${id}`)) as { summary?: unknown };
    if (typeof json?.summary !== 'string') return undefined;
    const text = json.summary.replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY);
    return text || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Malware findings per package, in input order. A package with no version is asked about every
 * release. Throws when any answer is missing or incomplete.
 */
export async function queryOsvMalware(
  pkgs: CheckedPackage[],
  active: () => boolean = () => true,
): Promise<OsvFinding[][]> {
  const ids: string[][] = [];
  for (let i = 0; i < pkgs.length; i += BATCH_SIZE) {
    const chunk = pkgs.slice(i, i + BATCH_SIZE);
    ids.push(
      ...(await queryBatch(
        active,
        chunk.map((p) => ({
          package: { name: p.name, ecosystem: p.ecosystem },
          ...(p.version ? { version: p.version } : {}),
        })),
      )),
    );
  }
  const summaries = new Map<string, string | undefined>();
  for (const id of new Set(ids.flat())) summaries.set(id, await summaryOf(active, id));
  return ids.map((list) =>
    [...new Set(list)].sort().map((id) => {
      const summary = summaries.get(id);
      return summary ? { id, summary } : { id };
    }),
  );
}

export function toAdvisories(findings: OsvFinding[]): CheckAdvisory[] {
  return findings.map((f) => ({ id: f.id, url: advisoryUrl(f.id), ...(f.summary ? { summary: f.summary } : {}) }));
}
