import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SubagentSummary, ThreadItem } from '@claudescope/shared';
import { RenderingProvider } from '../src/rendering/RenderingProvider.js';
import { RunByIdContext, ThreadList } from '../src/pages/session/ThreadView.js';

const SENT = 'Another Claude session sent a message:\n';
const REPORT =
  `${SENT}<agent-message from="a1b2">\n` +
  '[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n' +
  '  all good\n</agent-message>\n\nThat "other Claude session" is an agent of this session.';

const run = { agentId: 'a1b2', agentType: 'Explore', description: 'Check the parser' } as SubagentSummary;

function render(
  text: string,
  isMeta: boolean,
  runs: SubagentSummary[] = [run],
  compaction?: ThreadItem['compaction'],
): string {
  const item: ThreadItem = {
    uuid: 'u1',
    parentUuid: null,
    role: 'user',
    timestamp: '2026-01-01T00:00:00Z',
    isSidechain: false,
    blocks: [{ kind: 'text', type: 'text', text }],
    ...(isMeta ? { isMeta } : {}),
    ...(compaction ? { compaction } : {}),
  };
  return renderToStaticMarkup(
    createElement(
      RenderingProvider,
      null,
      createElement(
        RunByIdContext.Provider,
        { value: new Map(runs.map((r) => [r.agentId, r])) },
        createElement(ThreadList, { items: [item] }),
      ),
    ),
  );
}

describe('ThreadList messages of other agents', () => {
  it('folds a report and names its subagent, by id when the run is not known', () => {
    const html = render(REPORT, true);
    expect(html).not.toContain('tv-turn--user');
    expect(html).toContain('Message from a subagent');
    expect(html).toContain('Check the parser');
    expect(html).not.toContain('The report follows');
    expect(render(REPORT, true, [])).toContain('a1b2');
  });

  it('folds a message of another session without calling it a subagent', () => {
    const html = render(`${SENT}<cross-session-message from="a1b2">\nhi\n</cross-session-message>`, true);
    expect(html).not.toContain('tv-turn--user');
    expect(html).toContain('Message from another session');
    expect(html).not.toContain('Message from a subagent');
  });

  it('keeps the same words typed by a user as a user turn', () => {
    const html = render(REPORT, false);
    expect(html).toContain('tv-turn--user');
    expect(html).toContain('all good');
    expect(html).not.toContain('Message from');
  });

  it('folds a message that starts with the tag only when the harness added it', () => {
    const bare = '<agent-message from="a1b2">\nhalf way there\n</agent-message>';
    expect(render(bare, true)).toContain('Message from a subagent');
    const typed = render(bare, false);
    expect(typed).toContain('tv-turn--user');
    expect(typed).not.toContain('Message from');
  });
});

describe('ThreadList messages of the harness', () => {
  it.each([
    ['Stop hook feedback:\n- run the tests', 'Hook feedback'],
    ['Base directory for this skill: /skills/review', 'Skill instructions'],
    ['Your response above was cut off mid-stream', 'Automatic message'],
  ])('folds %j, but not when a user typed it', (text, label) => {
    const html = render(text, true);
    expect(html).not.toContain('tv-turn--user');
    expect(html).toContain(label);

    const typed = render(text, false);
    expect(typed).toContain('tv-turn--user');
    expect(typed).not.toContain(label);
  });

  it('keeps the line of an image as a user turn', () => {
    const html = render('[Image: source: /tmp/shot.png]', true);
    expect(html).toContain('tv-turn--user');
    expect(html).not.toContain('Automatic message');
  });
});

describe('ThreadList turns at a compaction', () => {
  it('folds the summary, but not the prompt that follows a compaction without one', () => {
    const summary = render('The work so far', false, [], { isSummaryTurn: true });
    expect(summary).not.toContain('tv-turn--user');
    expect(summary).toContain('Compaction summary');
    expect(summary).toContain('replaced the compacted context');

    const prompt = render('go on', false, [], { trigger: 'auto' });
    expect(prompt).toContain('tv-turn--user');
    expect(prompt).not.toContain('Compaction summary');
  });
});
