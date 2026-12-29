import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { RawEvent } from '@claudescope/shared';
import { claudeCodeConnector } from '../src/connectors/claude-code/claude-code.js';
import { assembleThread, buildSubagentRuns } from '../src/data/sessions/parser.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-skipped-records-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

// Asks the compiler, because test files are not typechecked: a list here would miss a new member.
function rawEventTypes(): string[] {
  const file = fileURLToPath(new URL('../../shared/src/events.ts', import.meta.url));
  const program = ts.createProgram([file], {
    noLib: true,
    types: [],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  });
  const checker = program.getTypeChecker();
  const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file)!)!);
  const union = checker.getDeclaredTypeOfSymbol(exported.find((s) => s.name === 'RawEvent')!);
  return (union.isUnion() ? union.types : [union]).flatMap((member) => {
    const tag = member.getProperty('type');
    const type = tag && checker.getTypeOfSymbol(tag);
    const literals = type?.isUnion() ? type.types : [type];
    return literals.map((literal) => {
      if (!literal?.isStringLiteral()) throw new Error(`${checker.typeToString(member)} has no literal type`);
      return literal.value;
    });
  });
}

async function skippedByReader(types: string[]): Promise<string[]> {
  const file = join(work, 'types.jsonl');
  writeFileSync(file, types.map((type) => JSON.stringify({ type })).join('\n'));
  const { mainEvents } = await claudeCodeConnector.loadSession('types', [file], { imageChars: 0 });
  const read = new Set<string>(mainEvents.map((e) => e.type));
  return types.filter((type) => !read.has(type));
}

const envelope = (uuid: string) => ({ uuid, parentUuid: null, sessionId: 's', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/p' });
const said = (type: 'user' | 'assistant', uuid: string, content: unknown, extra: object = {}) =>
  ({ type, ...envelope(uuid), message: { role: type, content }, ...extra }) as RawEvent;

// Reaches each state of the thread code: an open call, its result, and a compaction with its summary.
const conversation = (): RawEvent[] => [
  said('user', 'u1', 'go'),
  said('assistant', 'a1', [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'look', prompt: 'go' } }]),
  said('user', 'u2', [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }]),
  { type: 'system', subtype: 'compact_boundary', ...envelope('s1') },
  said('user', 'u3', 'summary', { isCompactSummary: true }),
  said('assistant', 'a2', [{ type: 'text', text: 'ok' }]),
];

const build = (main: RawEvent[], sub: RawEvent[]) => {
  const thread = assembleThread(main);
  return { thread, runs: buildSubagentRuns(thread, [{ agentId: 'x', agentType: '', description: 'look', events: sub }]) };
};

describe('records that the Claude Code reader skips', () => {
  it('are not used by the thread code, or they would vanish without an error', async () => {
    const types = rawEventTypes();
    expect(types).toEqual(expect.arrayContaining(['user', 'assistant', 'system', 'attachment', 'queue-operation']));
    const skipped = await skippedByReader(types);
    expect(skipped).not.toEqual([]);

    const used = new Set<string>();
    const watched = (type: string): RawEvent => {
      const note = (key: string | symbol): void => {
        if (key !== 'type') used.add(`${type}: ${String(key)}`);
      };
      return new Proxy({ type, ...envelope(type) } as RawEvent, {
        get: (target, key) => (note(key), Reflect.get(target, key)),
        has: (target, key) => (note(key), Reflect.has(target, key)),
        ownKeys: (target) => (note('its keys'), Reflect.ownKeys(target)),
        getOwnPropertyDescriptor: (target, key) => (note(key), Reflect.getOwnPropertyDescriptor(target, key)),
      });
    };
    const between = (): RawEvent[] => skipped.map(watched);
    const withSkipped = (): RawEvent[] => [...between(), ...conversation().flatMap((e) => [e, ...between()])];

    let built: unknown;
    try {
      built = build(withSkipped(), withSkipped());
    } finally {
      expect([...used], 'let the reader in connectors/claude-code/claude-code.ts read these types').toEqual([]);
    }
    expect(built).toEqual(build(conversation(), conversation()));
  });
});
