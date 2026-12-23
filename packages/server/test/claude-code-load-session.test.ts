import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawEvent } from '@claudescope/shared';
import { claudeCodeConnector } from '../src/connectors/claude-code/claude-code.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-claude-load-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const CHUNK = 1 << 20;

const load = async (name: string, content: string | Buffer): Promise<RawEvent[]> => {
  const file = join(work, `${name}.jsonl`);
  writeFileSync(file, content);
  return (await claudeCodeConnector.loadSession(name, [file])).mainEvents;
};

const event = (uuid: string, text = '') => ({ type: 'user', uuid, message: { role: 'user', content: text } });

// An event whose JSON takes exactly `bytes` bytes.
const eventOfSize = (uuid: string, bytes: number) =>
  event(uuid, 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(event(uuid)))));

const image = (data: string, media_type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type, data } });

describe('Claude Code loadSession with an image limit', () => {
  it('keeps the images that fit into the limit of the whole session, and never `toolUseResult`', async () => {
    const [a, tooBig, fits, late, svg] = ['a', 'b', 'c', 'd', 'e'].map((c, i) => c.repeat([40, 80, 60, 4, 400][i]!)) as [string, string, string, string, string];
    const rows = (big: string, last: string) => ({
      main: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'see' }, image(a, 'image/jpeg'), image(svg, 'image/svg+xml')] } },
        {
          type: 'user', uuid: 'u2',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [image(big), { type: 'text', text: 'x'.repeat(500) }, image(fits, 'image/webp')] }] },
        },
      ],
      sub: [{ type: 'user', uuid: 's1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: [image(last, 'image/gif')] }] } }],
    });
    const stored = rows(tooBig, late);
    const main = join(work, 'limited.jsonl');
    const sub = join(work, 'limited', 'subagents', 'agent-x.jsonl');
    mkdirSync(join(work, 'limited', 'subagents'), { recursive: true });
    const withResult = (events: object[]) => events.map((e) => JSON.stringify({ ...e, toolUseResult: { file: { base64: tooBig } } })).join('\n');
    writeFileSync(main, withResult(stored.main));
    writeFileSync(sub, withResult(stored.sub));

    const read = async (opts?: { imageChars: number }) => {
      const { mainEvents, subagents } = await claudeCodeConnector.loadSession('limited', [main, sub], opts);
      return { main: mainEvents, sub: subagents.flatMap((s) => s.events) };
    };
    expect(await read({ imageChars: 100 })).toEqual(rows('', ''));
    expect(await read()).toEqual(stored);
  });

  it('counts the images of a prompt that was queued while the agent worked', async () => {
    const queued = (data: string) => ({
      type: 'attachment', uuid: 'q1',
      attachment: { type: 'queued_command', prompt: [{ type: 'text', text: 'and this' }, image(data)] },
    });
    const file = join(work, 'queued.jsonl');
    writeFileSync(file, JSON.stringify(queued('a'.repeat(40))));
    const { mainEvents } = await claudeCodeConnector.loadSession('queued', [file], { imageChars: 0 });
    expect(mainEvents).toEqual([queued('')]);
  });
});

describe('Claude Code loadSession across read chunks', () => {
  it.each([
    ['the newline is the last byte of a chunk', CHUNK - 1, '\n'],
    ['the newline is the first byte of a chunk', CHUNK, '\n'],
    ['a chunk ends between CR and LF', CHUNK - 1, '\r\n'],
    ['a line is longer than two chunks', 2 * CHUNK + 10, '\n'],
  ])('keeps every event when %s', async (_name, firstLineBytes, eol) => {
    const events = [eventOfSize('first', firstLineBytes), event('second', 'two'), event('last', 'three')];
    expect(await load('edges', events.map((e) => JSON.stringify(e)).join(eol) + eol)).toEqual(events);
  });

  it('keeps a multi-byte character that a chunk boundary cuts at any byte', async () => {
    for (const before of [1, 2, 3]) {
      const textStart = JSON.stringify(event('emoji')).indexOf('""}}') + 1;
      const events = [event('emoji', `${'x'.repeat(CHUNK - before - textStart)}\u{1F680} caf\u00e9`), event('next', '\u4e16')];
      const content = Buffer.from(events.map((e) => JSON.stringify(e)).join('\n'));
      expect(content.indexOf(Buffer.from('\u{1F680}'))).toBe(CHUNK - before);
      expect(await load(`cut${before}`, content)).toEqual(events);
    }
  });

  it('skips blank and malformed lines only, and reads a last line without a newline', async () => {
    const [a, b, c] = [event('a'), event('b'), event('c')];
    const text = [JSON.stringify(a), '', '   ', '{"type":"user","uuid":"torn', '\r', JSON.stringify(b), JSON.stringify(c)].join('\n');
    expect(await load('dirty', text)).toEqual([a, b, c]);
  });

  it('returns what the other files hold when one is missing or cannot be read', async () => {
    const present = join(work, 'present.jsonl');
    writeFileSync(present, JSON.stringify(event('here')));
    const unreadable = join(work, 'a-directory.jsonl');
    mkdirSync(unreadable);
    const data = await claudeCodeConnector.loadSession('present', [join(work, 'gone.jsonl'), unreadable, present]);
    expect(data.mainEvents).toEqual([event('here')]);
    expect(await claudeCodeConnector.loadSession('gone', [join(work, 'gone.jsonl')])).toEqual({ mainEvents: [], subagents: [] });
  });

  it('lets other work run while a transcript is only partly parsed', async () => {
    const lines = Array.from({ length: 64 }, (_, i) => JSON.stringify(eventOfSize(`e${i}`, CHUNK / 8)));
    const parse = vi.spyOn(JSON, 'parse');
    const parsedAtTurns = new Set<number>();
    let done = false;
    const watch = (): void => {
      parsedAtTurns.add(parse.mock.calls.length);
      if (!done) setImmediate(watch);
    };
    setImmediate(watch);
    try {
      expect(await load('large', lines.join('\n'))).toHaveLength(64);
    } finally {
      done = true;
      parse.mockRestore();
    }
    expect([...parsedAtTurns].filter((n) => n > 0 && n < 64)).not.toEqual([]);
  });
});
