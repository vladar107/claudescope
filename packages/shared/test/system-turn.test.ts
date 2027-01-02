import { describe, expect, it } from 'vitest';
import type { ThreadBlock, ThreadItem } from '../src/index.js';
import { classifySystemText, classifySystemTurn, isInheritedCodexContext } from '../src/index.js';

describe('classifySystemText', () => {
  it('labels harness-injected turns by their leading tag', () => {
    expect(classifySystemText('<task-notification>...')).toBe('Task notification');
    expect(classifySystemText('<system-reminder>...')).toBe('System reminder');
    expect(classifySystemText('<bash-input>npm test</bash-input>')).toBe('Bash input');
    expect(classifySystemText('<bash-stdout>ok</bash-stdout>')).toBe('Bash output');
  });

  it('tolerates leading whitespace', () => {
    expect(classifySystemText('\n  <task-notification>x')).toBe('Task notification');
  });

  it('returns null for ordinary user text', () => {
    expect(classifySystemText('please fix the bug')).toBeNull();
    expect(classifySystemText('here is some <html> in my message')).toBeNull();
  });
});

describe('isInheritedCodexContext', () => {
  const inheritedTurn = `# AGENTS.md instructions for /repo

<INSTRUCTIONS>
Parent instructions
</INSTRUCTIONS>
<environment_context>
  <cwd>/repo</cwd>
</environment_context>

Original parent prompt`;

  it('classifies a complete Codex startup envelope on a sidechain', () => {
    expect(isInheritedCodexContext(inheritedTurn, true)).toBe(true);
  });

  it('leaves the same startup envelope unchanged on a top-level turn', () => {
    expect(isInheritedCodexContext(inheritedTurn, false)).toBe(false);
  });

  it('leaves ordinary sidechain user prose unchanged', () => {
    expect(isInheritedCodexContext('Please inspect the parser.', true)).toBe(false);
  });

  it('fails closed when a startup wrapper is incomplete', () => {
    expect(
      isInheritedCodexContext(
        '# AGENTS.md instructions for /repo\n<INSTRUCTIONS>Parent instructions',
        true,
      ),
    ).toBe(false);
    expect(
      isInheritedCodexContext('<environment_context><cwd>/repo</cwd>', true),
    ).toBe(false);
  });
});

describe('classifySystemTurn', () => {
  const SENT = 'Another Claude session sent a message:\n';
  const REPORT = `${SENT}<agent-message from="a1b2">\n[Subagent hand-back] all good\n</agent-message>`;
  const BARE_CROSS = '<cross-session-message from="other">\nhello\n</cross-session-message>';
  const CROSS = `${SENT}${BARE_CROSS}`;
  const NOTIFICATION = '<task-notification>done</task-notification>';
  const ENVIRONMENT = '<environment_context><cwd>/repo</cwd></environment_context>\n\nParent prompt';
  const HOOK = 'Stop hook feedback:\n- run the tests';
  const IMAGE_SOURCE = '[Image: source: /tmp/shot.png]';
  const IMAGE_SIZE = '[Image: original 3000x2000, displayed at 2000x1333. Multiply coordinates by 1.50.]';
  const image: ThreadBlock = { kind: 'attachment', attachment: {} };
  const tool: ThreadBlock = { kind: 'tool', id: 't', name: 'Bash', input: {} };

  const item = (text: string, extra: Partial<ThreadItem> = {}, more: ThreadBlock[] = []): ThreadItem => ({
    uuid: 'u', parentUuid: null, role: 'user', timestamp: '2026-01-01T00:00:00Z', isSidechain: false,
    blocks: [{ kind: 'text', type: 'text', text }, ...more], ...extra,
  });

  it('tells a subagent\'s report from a message of another session', () => {
    expect(classifySystemTurn(item(REPORT, { isMeta: true }))).toEqual({
      label: 'Message from a subagent',
      report: { from: 'a1b2', text: 'all good', isHandBack: true },
    });
    for (const cross of [CROSS, BARE_CROSS]) {
      expect(classifySystemTurn(item(cross, { isMeta: true }))).toEqual({ label: 'Message from another session' });
    }
  });

  it.each([
    [HOOK, 'Hook feedback'],
    ['Base directory for this skill: /skills/review\n\n# Review', 'Skill instructions'],
    ['The coordinator sent a message while you were working:\nstop', 'Message from the coordinator'],
    ['[SYSTEM NOTIFICATION - NOT USER INPUT]\nA task ended', 'System notification'],
    ['Your response above was cut off mid-stream', 'Automatic message'],
    ['<system-reminder>Stop hook feedback:</system-reminder>', 'System reminder'],
  ])('labels the harness turn %j, but only by its tag when a user typed it', (text, label) => {
    expect(classifySystemTurn(item(text, { isMeta: true }))).toEqual({ label });
    expect(classifySystemTurn(item(text))).toEqual(text.startsWith('<') ? { label } : null);
  });

  it.each<[string, ThreadItem]>([
    ['a report typed by the user', item(REPORT)],
    ['a message of another session typed by the user', item(CROSS)],
    ['the source line of an image', item(IMAGE_SOURCE, { isMeta: true })],
    ['the lines of several images', item(IMAGE_SIZE, { isMeta: true }, [{ kind: 'text', type: 'text', text: IMAGE_SOURCE }])],
    ['a harness text next to an attachment', item(HOOK, { isMeta: true }, [image])],
    ['a harness text next to a tool', item(HOOK, { isMeta: true }, [tool])],
    ['an assistant with a harness text', item(HOOK, { role: 'assistant', isMeta: true })],
    ['the tag of such a message typed by the user', item(BARE_CROSS)],
    ['a tag next to an attachment', item(NOTIFICATION, {}, [image])],
    ['a report next to an attachment', item(REPORT, { isMeta: true }, [image])],
    ['an assistant that starts with a tag', item(NOTIFICATION, { role: 'assistant' })],
    ['an assistant that quotes a report', item(REPORT, { role: 'assistant', isMeta: true })],
    ['the first prompt after a compaction', item('go on', { compaction: { trigger: 'auto', summary: 'so far' } })],
    ['a compaction summary next to an attachment', item('so far', { compaction: { isSummaryTurn: true } }, [image])],
    ['a Codex startup envelope outside a subagent', item(ENVIRONMENT)],
  ])('leaves %s under its own role', (_name, turn) => {
    expect(classifySystemTurn(turn)).toBeNull();
  });

  it('names a compaction summary before the tag that its text starts with', () => {
    const summary = item(NOTIFICATION, { compaction: { isSummaryTurn: true } });
    expect(classifySystemTurn(summary)).toEqual({ label: 'Compaction summary' });
  });

  it('names the parent context that a Codex subagent inherits', () => {
    expect(classifySystemTurn(item(ENVIRONMENT, { isSidechain: true }))).toEqual({ label: 'Inherited parent context' });
  });
});
