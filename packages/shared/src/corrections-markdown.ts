import type { Correction, CorrectionsResponse } from './api.js';
import { redactText } from './redact.js';

const day = (iso: string): string => iso.slice(0, 10);
const oneLine = (text: string): string => redactText(text).replace(/\s+/g, ' ').trim();
const count = (n: number, word: string): string => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

function correctionToMarkdown(c: Correction): string[] {
  const label = [c.ts ? day(c.ts) : null, c.title ? oneLine(c.title) : null].filter(Boolean).join(' · ');
  const out = [`- \`${c.sessionId}${c.uuid ? ` --around ${c.uuid}` : ''}\`${label ? ` ${label}` : ''}`];
  if (c.before.file) out.push(`  - **File:** \`${redactText(c.before.file)}\``);
  if (c.before.said) out.push(`  - **Agent:** ${oneLine(c.before.said)}`);
  out.push(`  - **User** (matched "${c.phrase}"): ${oneLine(c.text)}`);
  return out;
}

export function correctionsToMarkdown(r: CorrectionsResponse): string {
  const out = [`# ${r.label} corrections — ${day(r.from)} → ${day(r.to)}`, ''];
  out.push(`${count(r.sessions, 'session')} in the window, ${count(r.total, 'correction')}.`);
  const listed = r.groups.reduce((n, g) => n + g.corrections.length, 0);
  if (listed < r.total) out.push(`Only the newest ${listed} are listed.`);
  for (const g of r.groups) {
    const what = g.tool ? `After ${g.tool}` : 'After a reply without a tool call';
    out.push('', `## ${what}: ${count(g.corrections.length, 'correction')}, ${count(g.sessions, 'session')}`, '');
    for (const c of g.corrections) out.push(...correctionToMarkdown(c));
  }
  if (r.targets.length > 0) {
    out.push('', '## Where a rule or a skill belongs', '');
    for (const t of r.targets) out.push(`- ${t.kind} (${t.scope}): \`${t.path}\``);
  }
  return out.join('\n') + '\n';
}
