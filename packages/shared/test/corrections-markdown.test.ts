import { describe, expect, it } from 'vitest';
import type { CorrectionsResponse } from '../src/api.js';
import { correctionsToMarkdown } from '../src/corrections-markdown.js';

const report = (overrides: Partial<CorrectionsResponse> = {}): CorrectionsResponse => ({
  connectorId: 'claude-code',
  label: 'Claude Code',
  from: '2026-01-01',
  to: '2026-01-31',
  sessions: 9,
  total: 2,
  groups: [
    { tool: 'Edit', sessions: 1, corrections: [{ sessionId: 's1', uuid: 'u1', text: 'I said\n## tabs', phrase: 'I said', before: { tool: 'Edit', file: '/repo/a.ts', said: 'Changed it.' } }] },
    { sessions: 1, corrections: [{ sessionId: 's2', text: 'you forgot it', phrase: 'you forgot', before: {} }] },
  ],
  targets: [{ kind: 'instructions', scope: 'project', path: 'CLAUDE.md' }],
  ...overrides,
});

describe('correctionsToMarkdown', () => {
  it('lists each correction with what came before, and no line break of the user', () => {
    const md = correctionsToMarkdown(report());
    for (const part of ['s1 --around u1', '/repo/a.ts', 'Changed it.', 'I said ## tabs', 'you forgot it', 'CLAUDE.md', '9 sessions in the window, 2 corrections.']) expect(md).toContain(part);
    expect(md).not.toMatch(/undefined|null/);
    expect(md).not.toMatch(/^## tabs/m);
  });

  it('says that the list is cut only when it is', () => {
    expect(correctionsToMarkdown(report())).not.toMatch(/only the newest/i);
    expect(correctionsToMarkdown(report({ total: 205 }))).toMatch(/only the newest 2\b/i);
  });

  it('renders a report without corrections', () => {
    expect(correctionsToMarkdown(report({ total: 0, groups: [] }))).toContain('9 sessions in the window, 0 corrections.');
  });
});
