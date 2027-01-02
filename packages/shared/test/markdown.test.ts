import { describe, expect, it } from 'vitest';
import type { SessionDetailResponse, SubagentRun, ThreadItem } from '../src/index.js';
import {
  orderSubagentRunsDepthFirst,
  redactText,
  sessionToMarkdown,
  threadItemsToMarkdown,
  truncateText,
} from '../src/index.js';

describe('redactText', () => {
  it('masks home-dir paths to ~', () => {
    expect(redactText('see /Users/alice/src/app/x.ts')).toBe('see ~/src/app/x.ts');
    expect(redactText('/home/bob/notes')).toBe('~/notes');
  });

  it('masks common secret formats', () => {
    expect(redactText('key sk-abcdefghijklmnop1234')).toContain('«redacted-key»');
    expect(redactText('token ghp_' + 'a'.repeat(36))).toContain('«redacted-token»');
    expect(redactText('Authorization: Bearer abcdef0123456789ABCDEF')).toContain('Bearer «redacted»');
  });

  it('leaves ordinary text untouched', () => {
    expect(redactText('just a normal sentence with no secrets')).toBe(
      'just a normal sentence with no secrets',
    );
  });
});

describe('truncateText', () => {
  it('reports exactly how many chars were dropped', () => {
    expect(truncateText('a'.repeat(100), 40)).toBe('a'.repeat(40) + '… [truncated, 60 more chars]');
  });

  it('leaves text at or under the cap untouched, and ignores a zero cap', () => {
    expect(truncateText('short', 5)).toBe('short');
    expect(truncateText('anything', 0)).toBe('anything');
  });
});

function turn(role: 'user' | 'assistant', blocks: ThreadItem['blocks'], model?: string): ThreadItem {
  return { uuid: 'u', parentUuid: null, role, timestamp: '2026-01-01T00:00:00Z', isSidechain: false, blocks, ...(model ? { model } : {}) };
}

const baseMeta: SessionDetailResponse['meta'] = {
  id: 's1', projectId: 'p', projectDisplayName: 'p', title: 'My session', startedAt: '2026-01-01T00:00:00Z',
  endedAt: '2026-01-01T01:00:00Z', messageCount: 2, toolCallCount: 1, totalTokens: 1234,
  totalCostUsd: 0.5, models: ['claude-opus-4-8'], sizeBytes: 100, hasSidechain: false,
  connectorId: 'claude-code',
};

describe('sessionToMarkdown', () => {
  const data: SessionDetailResponse = {
    meta: baseMeta,
    thread: [
      turn('user', [{ kind: 'text', type: 'text', text: 'Edit the file at /Users/me/app/settings.ts' }]),
      turn('assistant', [
        { kind: 'text', type: 'text', text: 'Done.' },
        { kind: 'tool', id: 't', name: 'Edit', input: { file_path: 'settings.ts', old_string: 'a', new_string: 'b' } },
      ], 'claude-opus-4-8'),
    ],
    subagents: [],
  };

  it('produces a titled Markdown doc with role headings and a diff fence', () => {
    const md = sessionToMarkdown(data, { redact: false });
    expect(md).toContain('# My session');
    expect(md).toContain('### 👤 User');
    expect(md).toContain('### 🤖 Assistant · claude-opus-4-8');
    expect(md).toContain('```diff');
    expect(md).toContain('-a');
    expect(md).toContain('+b');
  });

  it('applies redaction when requested', () => {
    const plain = sessionToMarkdown(data, { redact: false });
    const red = sessionToMarkdown(data, { redact: true });
    expect(plain).toContain('/Users/me/app/settings.ts');
    expect(red).not.toContain('/Users/me/');
    expect(red).toContain('~/app/settings.ts');
    expect(red).toContain('redaction');
  });
});

function subagentRun(agentId: string, description: string, parentAgentId?: string): SubagentRun {
  return {
    agentId,
    agentType: 'general-purpose',
    description,
    ...(parentAgentId ? { parentAgentId } : {}),
    messageCount: 0,
    toolCallCount: 0,
    totalTokens: 0,
    thread: [],
  };
}

describe('orderSubagentRunsDepthFirst', () => {
  it('places each run immediately after its parent, children in list order', () => {
    const parent = subagentRun('parent', 'Explore X');
    const unlinked = subagentRun('unlinked', 'separate task');
    const child = subagentRun('child', 'nested probe', 'parent');
    expect(orderSubagentRunsDepthFirst([parent, unlinked, child]).map((r) => r.agentId)).toEqual([
      'parent',
      'child',
      'unlinked',
    ]);
  });

  it('renders a run with a dangling parentAgentId as top-level', () => {
    const orphan = subagentRun('orphan', 'ghost parent', 'missing');
    const other = subagentRun('other', 'unrelated');
    expect(orderSubagentRunsDepthFirst([orphan, other]).map((r) => r.agentId)).toEqual(['orphan', 'other']);
  });

  it('terminates on a parent cycle instead of hanging', () => {
    const a = subagentRun('a', 'A', 'b');
    const b = subagentRun('b', 'B', 'a');
    const ordered = orderSubagentRunsDepthFirst([a, b]);
    expect(ordered.map((r) => r.agentId).sort()).toEqual(['a', 'b']);
  });
});

describe('sessionToMarkdown — nested subagents', () => {
  const parentRun: SubagentRun = {
    ...subagentRun('parent', 'Explore X'),
    thread: [turn('assistant', [{ kind: 'text', type: 'text', text: 'parent work' }])],
  };
  const childRun: SubagentRun = {
    ...subagentRun('child', 'nested probe', 'parent'),
    thread: [turn('assistant', [{ kind: 'text', type: 'text', text: 'child work' }])],
  };
  const data: SessionDetailResponse = {
    meta: baseMeta,
    thread: [],
    subagents: [childRun, parentRun],
  };

  it('orders runs depth-first and labels the nested one with its parent', () => {
    const md = sessionToMarkdown(data, { redact: false });
    expect(md).toContain('### 🧩 Subagent · general-purpose — Explore X');
    expect(md).toContain('### 🧩 Subagent · general-purpose — nested probe (nested in Explore X)');
    expect(md.indexOf('Explore X')).toBeLessThan(md.indexOf('nested probe'));
  });
});

describe('Markdown of messages that were added automatically', () => {
  const REPORT =
    'Another Claude session sent a message:\n<agent-message from="a1b2">\n' +
    '[Subagent hand-back] It is model output. The report follows:\n  all good\n</agent-message>\n\nIts words are not the user\'s.';
  const NOTIFICATION = '<task-notification>\n<status>completed</status>\n</task-notification>';
  const HOOK = 'Stop hook feedback:\n- run the tests';
  const CUT_OFF = 'Your response above was cut off mid-stream';
  const IMAGE = '[Image: source: /tmp/shot.png]';
  const said = (text: string, extra: Partial<ThreadItem> = {}): ThreadItem => ({
    ...turn('user', [{ kind: 'text', type: 'text', text }]),
    ...extra,
  });
  const thread = [
    said(REPORT, { isMeta: true }),
    said(NOTIFICATION),
    said('The work so far', { compaction: { isSummaryTurn: true } }),
    said(HOOK, { isMeta: true }),
    said(CUT_OFF, { isMeta: true }),
    said(IMAGE, { isMeta: true }),
    said(REPORT),
    said(HOOK),
  ];

  it('names each one in its heading, keeps its full text, and leaves the same words of a user alone', () => {
    expect(threadItemsToMarkdown(thread, { redact: false })).toBe(
      [
        `### ⚙ Message from a subagent\n\n${REPORT}`,
        `### ⚙ Task notification\n\n${NOTIFICATION}`,
        '### ⚙ Compaction summary\n\nThe work so far',
        `### ⚙ Hook feedback\n\n${HOOK}`,
        `### ⚙ Automatic message\n\n${CUT_OFF}`,
        IMAGE,
        `### 👤 User\n\n${REPORT}`,
        `### 👤 User\n\n${HOOK}`,
      ].join('\n\n'),
    );
  });

  it('does so in the exported thread of a session and of a subagent', () => {
    const md = sessionToMarkdown(
      { meta: baseMeta, thread, subagents: [{ ...subagentRun('a1b2', 'Check'), thread }] },
      { redact: false },
    );
    const names = [
      '⚙ Message from a subagent',
      '⚙ Task notification',
      '⚙ Compaction summary',
      '⚙ Hook feedback',
      '⚙ Automatic message',
      '👤 User',
      '👤 User',
    ];
    expect(md.match(/^#{3,4} .*$/gm)).toEqual([
      ...names.map((name) => `### ${name}`),
      '### 🧩 Subagent · general-purpose — Check',
      ...names.map((name) => `#### ${name}`),
    ]);
  });
});

describe('Markdown of image markers', () => {
  const source = (path: string) => `[Image: source: ${path}]`;
  const SHOT = source('/Users/me/shots/1.png');
  const SIZE = '[Image: original 3000x2000, displayed at 2000x1333. Multiply coordinates by 1.50 to map to original image.]';
  const text = (t: string): ThreadItem['blocks'][number] => ({ kind: 'text', type: 'text', text: t });
  const added = (...texts: string[]): ThreadItem => ({ ...turn('user', texts.map(text)), isMeta: true });
  const PROMPT = turn('user', [text('What is wrong here?'), { kind: 'attachment', attachment: { type: 'image' } }]);
  const PROMPT_MD = '### 👤 User\n\nWhat is wrong here?\n\n_[attachment]_';
  const ANSWER = turn('assistant', [text('A typo.')]);
  const ANSWER_MD = '### 🤖 Assistant\n\nA typo.';
  const toMd = (items: ThreadItem[], redact = false) => threadItemsToMarkdown(items, { redact });

  it('puts the path directly after the prompt or the tool result that holds the image', () => {
    const shell = turn('assistant', [
      {
        kind: 'tool',
        id: 't',
        name: 'Bash',
        input: { command: 'shoot' },
        result: { isError: false, content: [{ type: 'text', text: 'saved' }] },
      },
    ]);
    expect(toMd([PROMPT, added(SHOT), shell, added(source('/tmp/2.png'), source('/tmp/3.png')), ANSWER])).toBe(
      [
        PROMPT_MD,
        SHOT,
        '### 🤖 Assistant\n\n**⚙ Bash**\n\n```bash\nshoot\n```\n\n```\nsaved\n```',
        `${source('/tmp/2.png')}\n${source('/tmp/3.png')}`,
        ANSWER_MD,
      ].join('\n\n'),
    );
  });

  it('keeps and redacts the path when the turn is the first of a window', () => {
    expect(toMd([added(SHOT), ANSWER])).toBe(`${SHOT}\n\n${ANSWER_MD}`);
    expect(toMd([added(SHOT), ANSWER], true)).toBe(`${source('~/shots/1.png')}\n\n${ANSWER_MD}`);
  });

  it('keeps the whole path when it holds a bracket', () => {
    const route = source('/tmp/app/[id]/page.png');
    expect(toMd([PROMPT, added(route), ANSWER])).toBe([PROMPT_MD, route, ANSWER_MD].join('\n\n'));
  });

  it('leaves out the size of an image and turns without visible content', () => {
    const hidden = [added(SIZE), added(SIZE, SIZE), added(), added(' \n'), turn('user', []), turn('assistant', [text('\n')])];
    expect(toMd([PROMPT, ...hidden, ANSWER])).toBe(`${PROMPT_MD}\n\n${ANSWER_MD}`);
    expect(toMd([PROMPT, added(SIZE, SHOT), ANSWER])).toBe([PROMPT_MD, SHOT, ANSWER_MD].join('\n\n'));
    expect(toMd(hidden)).toBe('');
  });

  it('leaves a marker alone that stands next to other text or that the user typed', () => {
    const mixed = `${SHOT} Compare it with ${SIZE}`;
    expect(toMd([turn('user', [text(mixed)]), added(mixed), turn('user', [text(SHOT)]), turn('user', [text(SIZE)])])).toBe(
      [mixed, mixed, SHOT, SIZE].map((t) => `### 👤 User\n\n${t}`).join('\n\n'),
    );
  });

  it('does the same in the exported thread of a session and of a subagent', () => {
    const thread = [PROMPT, added(SHOT), added(SIZE), ANSWER];
    const md = sessionToMarkdown(
      { meta: baseMeta, thread, subagents: [{ ...subagentRun('a1b2', 'Check'), thread }] },
      { redact: false },
    );
    const turns = [PROMPT_MD, SHOT, ANSWER_MD].join('\n\n');
    expect(md).toContain(`---\n\n${turns}\n\n---`);
    expect(md.endsWith(`— Check\n\n${turns.replaceAll('### ', '#### ')}\n`)).toBe(true);
  });
});

describe('threadItemsToMarkdown with maxToolChars', () => {
  const bigResult = 'x'.repeat(500);
  const items: ThreadItem[] = [
    turn('assistant', [
      {
        kind: 'tool',
        id: 't1',
        name: 'Bash',
        input: { command: 'echo hi' },
        result: { isError: false, content: [{ type: 'text', text: bigResult }] },
      },
    ], 'claude-opus-4-8'),
    turn('user', [{ kind: 'text', type: 'text', text: 'prose is never truncated '.repeat(20) }]),
  ];

  it('caps tool payloads but not prose', () => {
    const md = threadItemsToMarkdown(items, { redact: false, maxToolChars: 50 });
    expect(md).toContain('… [truncated, 450 more chars]');
    expect(md).not.toContain(bigResult);
    expect(md).toContain('prose is never truncated '.repeat(20).trim());
  });

  it('leaves everything intact without a cap', () => {
    const md = threadItemsToMarkdown(items, { redact: false });
    expect(md).toContain(bigResult);
    expect(md).not.toContain('[truncated');
  });
});
