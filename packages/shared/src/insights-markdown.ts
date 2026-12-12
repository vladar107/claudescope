/**
 * Render per-harness insights (GET /api/analytics/insights) to Markdown,
 * shared by the `claudescope insights` CLI, the MCP tool and the web "Copy as
 * Markdown" button. Session titles and details are masked with `redactText`,
 * since the output usually lands in an agent's context.
 */

import type { InsightFinding, InsightsResponse } from './api.js';
import { redactText } from './redact.js';

const day = (iso: string): string => iso.slice(0, 10);
const num = (n: number): string => n.toLocaleString('en-US');
const MAX_SUBJECTS = 15;

function trend(f: InsightFinding): string | null {
  if (f.weekly.length < 2 || f.weekly.every((w) => w.count === 0)) return null;
  return f.weekly.map((w) => w.count).join(' → ');
}

function savings(f: InsightFinding): string | null {
  const s = f.estimatedSavings;
  if (!s) return null;
  const parts = [
    s.costUsd !== undefined ? `~$${s.costUsd.toFixed(2)}` : null,
    s.tokens !== undefined ? `~${num(s.tokens)} tokens` : null,
  ].filter(Boolean);
  return parts.length > 0 ? `${parts.join(', ')} (${s.basis})` : null;
}

function findingToMarkdown(f: InsightFinding, i: number): string[] {
  const out = [`### ${i + 1}. [${f.severity}] ${redactText(f.title)}`, '', `- **Detector:** ${f.detector}`];
  out.push(`- **What:** ${redactText(f.detail)}`);
  out.push(`- **Consider:** ${f.suggestion}`);
  const t = trend(f);
  if (t) out.push(`- **Weekly:** ${t}`);
  const s = savings(f);
  if (s) out.push(`- **Estimated saving:** ${s}`);
  if (f.subjects && f.subjects.length > 0) {
    const shown = f.subjects.slice(0, MAX_SUBJECTS).join(', ');
    const more = f.subjects.length - MAX_SUBJECTS;
    out.push(`- **Items:** ${shown}${more > 0 ? `, and ${more} more` : ''}`);
  }
  if (f.targets.length > 0) {
    out.push(`- **Change in:** ${f.targets.map((t) => `\`${t.path}\`${t.note ? ` (${t.note})` : ''}${t.scope === 'project' ? ' in the repo' : ''}`).join(', ')}`);
  }
  if (f.evidence.length > 0) {
    out.push('- **Evidence:**');
    for (const e of f.evidence) {
      const at = e.uuid ? ` --around ${e.uuid}` : '';
      const label = [e.ts ? day(e.ts) : null, e.title ? redactText(e.title) : null, e.detail ? redactText(e.detail) : null]
        .filter(Boolean)
        .join(' · ');
      out.push(`  - \`${e.sessionId}${at}\`${label ? ` ${label}` : ''}`);
    }
  }
  return out;
}

export function insightsToMarkdown(r: InsightsResponse): string {
  const out = [`# ${r.label} insights — ${day(r.from)} → ${day(r.to)}`, ''];
  out.push(`${num(r.sessions)} ${r.sessions === 1 ? 'session' : 'sessions'} in the window.`);

  if (r.findings.length === 0) {
    out.push('', r.sessions === 0 ? '_No sessions in range._' : '_No findings._');
  } else {
    out.push('', '## Findings', '');
    r.findings.forEach((f, i) => out.push(...findingToMarkdown(f, i), ''));
    out.pop();
  }

  const unavailable = r.detectors.filter((d) => !d.available);
  if (unavailable.length > 0) {
    out.push('', '## Not available for this harness', '');
    for (const d of unavailable) out.push(`- ${d.detector}: ${d.reason ?? 'unavailable'}`);
  }

  if (r.config.length > 0) {
    out.push('', '## Config files', '');
    for (const c of r.config) {
      out.push(`- ${c.kind} (${c.scope}): \`${c.path}\`${c.note ? ` — ${c.note}` : ''}`);
    }
  }
  return out.join('\n') + '\n';
}
