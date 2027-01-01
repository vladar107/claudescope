import { describe, expect, it } from 'vitest';
import type { RawEvent } from '@claudescope/shared';
import { assembleThread, buildSubagentRuns } from '../src/data/sessions/parser.js';
import type { SubagentSource } from '../src/data/sessions/loader.js';
import { buildAgentMessages } from '../src/data/live/agent-messages.js';
import { claudeCodeConnector } from '../src/connectors/claude-code/claude-code.js';
import { codexConnector } from '../src/connectors/codex/codex.js';

const at = (s: number) => new Date(Date.parse('2026-01-01T01:00:00.000Z') + s * 1000).toISOString();

function row(type: 'user' | 'assistant', uuid: string, content: unknown, s: number): RawEvent {
  return {
    type,
    uuid,
    parentUuid: null,
    sessionId: 's',
    timestamp: at(s),
    cwd: '/x',
    isSidechain: false,
    message: { role: type, content },
  } as unknown as RawEvent;
}

const text = (t: string) => [{ type: 'text', text: t }];
const toolUse = (id: string, name: string, input: unknown = {}) => ({ type: 'tool_use', id, name, input });
const toolResult = (id: string, content: string, is_error = false) => [
  { type: 'tool_result', tool_use_id: id, content, ...(is_error ? { is_error } : {}) },
];

function source(agentId: string, events: RawEvent[], extra: Partial<SubagentSource> = {}): SubagentSource {
  return { agentId, agentType: 'general-purpose', description: agentId, events, ...extra };
}

function build(
  connectorId: string,
  main: RawEvent[],
  sources: SubagentSource[],
  activeAgentIds: string[] = [],
) {
  const thread = assembleThread(main);
  const runs = buildSubagentRuns(thread, sources);
  return buildAgentMessages({
    connectorId,
    thread,
    runs,
    signals: (connectorId === 'codex' ? codexConnector : claudeCodeConnector).interAgentSignals,
    activeAgentIds: new Set(activeAgentIds),
  });
}

const child = (id: string, last = 'report') => [
  row('user', `${id}-u`, text('do it'), 2),
  row('assistant', `${id}-a`, text(last), 10),
];

describe('buildAgentMessages', () => {
  it('derives spawn and result from a foreground call and its tool result', () => {
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'dig', prompt: 'find it' })], 1),
        row('user', 'u2', toolResult('t1', 'found it'), 20),
      ],
      [source('r1', child('r1'), { description: 'dig', toolUseId: 't1' })],
    );
    expect(msgs.map((m) => m.kind)).toEqual(['spawn', 'result']);
    expect(msgs[0]).toMatchObject({ from: 'main', to: 'r1', text: 'find it', anchorUuid: 'a1' });
    expect(msgs[1]).toMatchObject({ from: 'r1', to: 'main', text: 'found it' });
  });

  it('takes a background result from the hand-back row, not the launch acknowledgement', () => {
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'dig', prompt: 'p', run_in_background: 'true' })], 1),
        row('user', 'u2', toolResult('t1', 'Async agent launched successfully. agentId: r1'), 2),
        row('user', 'u3', text('<agent-message from="r1">[Subagent hand-back] the real report</agent-message>'), 30),
      ],
      [source('r1', child('r1'), { description: 'dig', toolUseId: 't1' })],
    );
    const result = msgs.filter((m) => m.kind === 'result');
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ from: 'r1', to: 'main', text: 'the real report', anchorUuid: 'u3' });
  });

  it('ignores the launch acknowledgement and falls back to the run\'s last text', () => {
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'dig', prompt: 'p', run_in_background: true })], 1),
        row('user', 'u2', toolResult('t1', 'Async agent launched successfully.'), 2),
      ],
      [source('r1', child('r1', 'final words'), { description: 'dig', toolUseId: 't1' })],
    );
    expect(msgs.find((m) => m.kind === 'result')).toMatchObject({ text: 'final words', anchorAgentId: 'r1' });
  });

  it('emits a task notification with its status, and drops ids that match no run', () => {
    const note = (id: string, status: string) =>
      `<task-notification><task-id>${id}</task-id><status>${status}</status><summary>S ${id}</summary></task-notification>`;
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'dig', prompt: 'p' })], 1),
        row('user', 'u2', text(note('r1', 'failed')), 40),
        row('user', 'u3', text(note('bash9', 'completed')), 41),
      ],
      [source('r1', child('r1'), { description: 'dig', toolUseId: 't1' })],
      ['r1'],
    );
    const n = msgs.filter((m) => m.kind === 'notification');
    expect(n).toEqual([expect.objectContaining({ from: 'r1', to: 'main', status: 'failed', text: 'S r1' })]);
  });

  it('links a SendMessage from main to a finished run and flags a failed call', () => {
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'dig', prompt: 'p' })], 1),
        row('user', 'u2', toolResult('t1', 'done'), 20),
        row('assistant', 'a2', [toolUse('t2', 'SendMessage', { to: 'r1', message: 'one more thing' })], 50),
        row('user', 'u3', toolResult('t2', 'no such agent', true), 51),
      ],
      [source('r1', child('r1'), { description: 'dig', toolUseId: 't1' })],
    );
    expect(msgs.find((m) => m.kind === 'message')).toMatchObject({
      from: 'main', to: 'r1', text: 'one more thing', status: 'error', anchorUuid: 'a2',
    });
  });

  it('attributes a nested spawn to the parent run, not main', () => {
    const p1 = [
      row('user', 'p1-u', text('go'), 2),
      row('assistant', 'p1-a', [toolUse('t2', 'Agent', { description: 'sub', prompt: 'deeper' })], 5),
      row('user', 'p1-r', toolResult('t2', 'sub done'), 12),
    ];
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'top', prompt: 'p' })], 1),
        row('user', 'u2', toolResult('t1', 'top done'), 20),
      ],
      [
        source('p1', p1, { description: 'top', toolUseId: 't1' }),
        source('p2', child('p2'), { description: 'sub', toolUseId: 't2', parentAgentId: 'p1' }),
      ],
    );
    const spawn = msgs.find((m) => m.kind === 'spawn' && m.to === 'p2')!;
    expect(spawn).toMatchObject({ from: 'p1', anchorUuid: 'p1-a', anchorAgentId: 'p1', text: 'deeper' });
    expect(msgs.find((m) => m.kind === 'result' && m.from === 'p2')).toMatchObject({ to: 'p1' });
  });

  it('resolves a Codex target path to its run, and leaves wait_agent without one', () => {
    const msgs = build(
      'codex',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Task', { description: '/root/worker', prompt: 'p' })], 1),
        row('user', 'u2', toolResult('t1', '{"task_name":"/root/worker"}'), 2),
        row('assistant', 'a2', [
          toolUse('t2', 'send_message', { target: '/root/worker', message: 'hi' }),
          toolUse('t3', 'followup_task', { target: 'worker', message: 'again' }),
          toolUse('t4', 'wait_agent', { timeout_ms: 1000 }),
          toolUse('t5', 'interrupt_agent', { target: '/root/ghost' }),
        ], 30),
      ],
      [source('thread-1', child('thread-1'), { description: '/root/worker', toolUseId: 't1' })],
    );
    expect(msgs.filter((m) => m.kind === 'message').map((m) => m.to)).toEqual(['thread-1', 'thread-1']);
    expect(msgs.find((m) => m.kind === 'wait')).not.toHaveProperty('to');
    expect(msgs.find((m) => m.kind === 'stop')).toBeUndefined();
    expect(msgs.find((m) => m.kind === 'result')).toMatchObject({ text: 'report', anchorAgentId: 'thread-1' });
  });

  it('records only spawn and result for a spawn-result agent, and nothing for none', () => {
    const main = [
      row('user', 'u1', text('go'), 0),
      row('assistant', 'a1', [
        toolUse('t1', 'Task', { description: 'dig', prompt: 'p' }),
        toolUse('t2', 'SendMessage', { to: 'r1', message: 'hi' }),
      ], 1),
      row('user', 'u2', toolResult('t1', 'done'), 20),
    ];
    const sources = [source('r1', child('r1'), { description: 'dig', toolUseId: 't1' })];
    expect(build('pi', main, sources).map((m) => m.kind)).toEqual(['spawn', 'result']);
    expect(build('junie', main, sources)).toEqual([]);
  });

  it('strips the hand-back prefix when a newline follows the opening tag', () => {
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'dig', prompt: 'p', run_in_background: true })], 1),
        row('user', 'u3', text('<agent-message from="r1">\n[Subagent hand-back] report</agent-message>'), 30),
      ],
      [source('r1', child('r1'), { description: 'dig', toolUseId: 't1' })],
    );
    expect(msgs.find((m) => m.kind === 'result')).toMatchObject({ text: 'report' });
  });

  it('keeps a stop on a run id and drops wait/stop on a shell task id', () => {
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'dig', prompt: 'p' })], 1),
        row('user', 'u2', toolResult('t1', 'done'), 20),
        row('assistant', 'a2', [
          toolUse('t2', 'TaskStop', { task_id: 'r1' }),
          toolUse('t3', 'TaskStop', { task_id: 'b4k2m9x1q' }),
          toolUse('t4', 'TaskOutput', { task_id: 'b4k2m9x1q' }),
        ], 50),
      ],
      [source('r1', child('r1'), { description: 'dig', toolUseId: 't1' })],
    );
    expect(msgs.filter((m) => m.kind === 'stop' || m.kind === 'wait').map((m) => [m.kind, m.to])).toEqual([['stop', 'r1']]);
  });

  it('gives a foreground spawn no result until its own tool result arrives', () => {
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'dig', prompt: 'p' })], 1),
      ],
      [source('r1', child('r1', 'Let me check X'), { description: 'dig', toolUseId: 't1' })],
    );
    expect(msgs.map((m) => m.kind)).toEqual(['spawn']);
  });

  it('emits one result per hand-back of a resumed run', () => {
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Agent', { description: 'dig', prompt: 'p', run_in_background: true })], 1),
        row('user', 'u2', text('<agent-message from="r1">[Subagent hand-back] first</agent-message>'), 30),
        row('user', 'u3', text('<agent-message from="r1">[Subagent hand-back] second</agent-message>'), 60),
      ],
      [source('r1', child('r1'), { description: 'dig', toolUseId: 't1' })],
    );
    expect(msgs.filter((m) => m.kind === 'result').map((m) => m.text)).toEqual(['first', 'second']);
  });

  it('never takes a Workflow call result as a run result', () => {
    const msgs = build(
      'claude-code',
      [
        row('user', 'u1', text('go'), 0),
        row('assistant', 'a1', [toolUse('t1', 'Workflow', {})], 1),
        row('user', 'u2', toolResult('t1', 'Workflow launched. Run ID: wf_abc'), 2),
      ],
      [source('w1', child('w1', 'built it'), { agentType: 'workflow-subagent', workflowId: 'wf_abc' })],
    );
    const result = msgs.filter((m) => m.kind === 'result');
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ text: 'built it', anchorAgentId: 'w1' });
  });

  describe('with a report that the run hands back', () => {
    const DELIVERED = '{"success":true,"message":"Report delivered to your caller."}';
    const FAILED = '{"success":false,"message":"Nothing was sent: the caller is gone."}';
    const SENT = 'Another Claude session sent a message:\n';
    const NOTICE = '\n\nThat "other Claude session" is an agent working inside this same session.';
    const REPORT =
      `${SENT}<agent-message from="r1">\n` +
      '[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:\n' +
      `  found it\n    in the parser\n</agent-message>${NOTICE}`;
    const meta = (event: RawEvent) => ({ ...(event as object), isMeta: true }) as RawEvent;
    const launched = (foregroundResult?: string) => [
      row('user', 'u1', text('go'), 0),
      row('assistant', 'a1', [
        toolUse('t1', 'Agent', { description: 'dig', prompt: 'p', ...(foregroundResult ? {} : { run_in_background: true }) }),
      ], 1),
      row('user', 'u2', toolResult('t1', foregroundResult ?? 'Async agent launched successfully.'), foregroundResult ? 12 : 2),
    ];
    const handedBack = (answer: string) =>
      source('r1', [
        row('user', 'r1-u', text('p'), 2),
        row('assistant', 'r1-a', text('Let me look.'), 5),
        row('assistant', 'r1-h', [toolUse('h1', 'SubagentHandback', { message: 'found it\n  in the parser' })], 10),
        row('user', 'r1-r', toolResult('h1', answer), 11),
      ], { description: 'dig', toolUseId: 't1' });
    const results = (main: RawEvent[], answer = DELIVERED) =>
      build('claude-code', [...launched(), ...main], [handedBack(answer)]).filter((m) => m.kind === 'result');

    it('lists the record of the main thread once, without the text around the report', () => {
      const found = results([meta(row('user', 'u3', REPORT, 12))]);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ from: 'r1', to: 'main', text: 'found it\n  in the parser', anchorUuid: 'u3' });
      expect(found[0]).not.toHaveProperty('anchorAgentId');
    });

    it.each([
      ['there is no such record', []],
      ['a user typed the same words', [row('user', 'u3', REPORT.replace('found it', 'pasted'), 12)]],
      ['the record is a message of another session', [
        meta(row('user', 'u3', `${SENT}<cross-session-message from="r1">\nhi\n</cross-session-message>${NOTICE}`, 12)),
      ]],
    ])('takes the delivered hand-back call when %s', (_, main) => {
      const found = results(main);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        from: 'r1', to: 'main', text: 'found it\n  in the parser', anchorUuid: 'r1-h', anchorAgentId: 'r1',
      });
    });

    it('does not list a report that was not delivered', () => {
      expect(results([], FAILED).map((m) => m.text)).not.toContain('found it\n  in the parser');
    });

    const record = (uuid: string, body: string, s: number) =>
      meta(row('user', uuid, `${SENT}<agent-message from="r1">\n${body}\n</agent-message>${NOTICE}`, s));
    const reportRecord = (uuid: string, report: string, s: number) =>
      record(uuid, `[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n  ${report}`, s);
    const handBack = (n: number, report: string, s: number) => [
      row('assistant', `r1-h${n}`, [toolUse(`h${n}`, 'SubagentHandback', { message: report })], s),
      row('user', `r1-r${n}`, toolResult(`h${n}`, DELIVERED), s + 1),
    ];
    const started = row('user', 'r1-u', text('p'), 2);
    const sent = [
      row('assistant', 'r1-m', [toolUse('m1', 'SendMessage', { to: 'main', message: 'half way there' })], 5),
      row('user', 'r1-mr', toolResult('m1', '{"success":true}'), 6),
    ];
    const list = (main: RawEvent[], run: RawEvent[], active = false) =>
      build('claude-code', main, [source('r1', [started, ...run], { description: 'dig', toolUseId: 't1' })], active ? ['r1'] : []);
    const briefly = (msgs: ReturnType<typeof list>) =>
      msgs.filter((m) => m.kind !== 'spawn').map((m) => [m.kind, m.from, m.text]);

    it('lists a message sent during the run once, as the call that sent it', () => {
      const main = [...launched(), record('u3', 'half way there', 7)];
      expect(briefly(list(main, sent, true))).toEqual([['message', 'r1', 'half way there']]);
    });

    it('lists the report also after a message sent during the run, from the call or from its record', () => {
      const main = [...launched(), record('u3', 'half way there', 7)];
      const run = [...sent, ...handBack(1, 'found it', 10)];
      const both = [['message', 'r1', 'half way there'], ['result', 'r1', 'found it']];
      expect(briefly(list(main, run))).toEqual(both);
      expect(briefly(list([...main, reportRecord('u4', 'found it', 12)], run))).toEqual(both);
    });

    const resumed = [
      ...handBack(1, 'first', 10),
      row('user', 'r1-u2', text('look again'), 30),
      ...handBack(2, 'second', 40),
    ];

    const first = (s: number) => reportRecord('u3', 'first', s);
    const second = (s: number) => reportRecord('u4', 'second', s);

    it.each([
      ['a background run without records', launched(), ['r1-h1', 'r1-h2']],
      ['a background run with a record of the first', [...launched(), first(12)], ['u3', 'r1-h2']],
      ['a background run with a record of the second', [...launched(), second(42)], ['r1-h1', 'u4']],
      ['a background run with both records', [...launched(), first(12), second(42)], ['u3', 'u4']],
      ['a background run whose records both came after the second', [...launched(), first(44), second(45)], ['u3', 'u4']],
      ['a foreground run without records', launched('first'), ['a1', 'r1-h2']],
      ['a foreground run with a record of the second', [...launched('first'), second(42)], ['a1', 'u4']],
    ])('lists each report of a resumed run once: %s', (_, main, anchors) => {
      const found = list(main, resumed).filter((m) => m.kind === 'result');
      expect(found.map((m) => [m.text, m.anchorUuid])).toEqual([['first', anchors[0]], ['second', anchors[1]]]);
    });

    it('keeps the result of a foreground launch that the run did not hand back, when a later report was', () => {
      const run = [
        row('assistant', 'r1-a', text('first'), 10),
        row('user', 'r1-u2', text('look again'), 30),
        ...handBack(2, 'second', 40),
      ];
      const found = list(launched('first'), run).filter((m) => m.kind === 'result');
      expect(found.map((m) => [m.text, m.anchorUuid])).toEqual([['first', 'a1'], ['second', 'r1-h2']]);
    });

    it('does not take the result of a foreground launch for a later report', () => {
      const run = [
        ...handBack(0, 'launch result', 8),
        row('user', 'r1-u1', text('look again'), 20),
        ...handBack(1, 'first', 22),
        row('user', 'r1-u2', text('and again'), 30),
        ...handBack(2, 'second', 40),
      ];
      const found = list([...launched('launch result'), reportRecord('u3', 'first', 24)], run);
      expect(found.slice(-2).map((m) => [m.kind, m.text, m.anchorUuid])).toEqual([
        ['result', 'first', 'u3'],
        ['result', 'second', 'r1-h2'],
      ]);
    });

    it.each([
      ['alone', 'found  it\n\nin the parser'],
      ['with lines of the harness after it', 'found  it\n\nin the parser\n\nagentId: r1\n<usage>total_tokens: 12</usage>'],
    ])('links the report to a foreground launch whose result holds it %s', (_, result) => {
      const found = list(launched(result), handBack(1, 'found  it\n\nin the parser', 10)).filter((m) => m.kind === 'result');
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ from: 'r1', to: 'main', anchorUuid: 'a1' });
      expect(found[0]!.text).toMatch(/^found  it\n\nin the parser/);
    });

    describe('and a foreground launch whose result only points to it', () => {
      const POINTER =
        '\n\n  This agent\'s report was delivered to you as a message from "r1" (its SubagentHandback call). ' +
        'Read it there; it is not repeated here.';

      it.each([
        ['from the hand-back call without a record', [], handBack(1, 'first', 10), [['first', 'r1-h1']]],
        ['from its record', [first(12)], handBack(1, 'first', 10), [['first', 'u3']]],
        ['from its record when the run is not read to its end', [first(12)], [], [['first', 'u3']]],
        ['once per report of a resumed run without records', [], resumed, [['first', 'r1-h1'], ['second', 'r1-h2']]],
        ['once per report of a resumed run with one record', [second(42)], resumed, [['first', 'r1-h1'], ['second', 'u4']]],
      ])('lists the report %s', (_, records, run, expected) => {
        const found = list([...launched(POINTER), ...records], run).filter((m) => m.kind === 'result');
        expect(found.map((m) => [m.text, m.anchorUuid])).toEqual(expected);
      });

      it('lists nothing for the launch when the report is nowhere to be found', () => {
        expect(briefly(list(launched(POINTER), []))).toEqual([]);
      });
    });
  });
});
