import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawEvent } from '@claudescope/shared';
import { claudeCodeConnector } from '../src/connectors/claude-code/claude-code.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-claude-load-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const CHUNK = 1 << 20;

// The largest read chunk differs between a request without images and any other one.
const CHUNK_MODES = [
  { mode: 'all images', opts: undefined, chunk: CHUNK },
  { mode: 'no images', opts: { imageChars: 0 }, chunk: 8 * CHUNK },
];

const load = async (name: string, content: string | Buffer, opts?: { imageChars: number }): Promise<RawEvent[]> => {
  const file = join(work, `${name}.jsonl`);
  writeFileSync(file, content);
  return (await claudeCodeConnector.loadSession(name, [file], opts)).mainEvents;
};

const jsonl = (events: object[]): string => events.map((e) => JSON.stringify(e)).join('\n');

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
    const content = (data: string) => [{ type: 'text', text: 'and this' }, image(data)];
    const stored = (data: string) => ({ type: 'attachment', uuid: 'q1', attachment: { type: 'queued_command', prompt: content(data) } });
    const shown = (data: string) => ({ type: 'user', uuid: 'q1', message: { role: 'user', content: content(data) } });
    for (const data of ['a'.repeat(40), 'a'.repeat(5000)]) {
      expect(await load('queued', JSON.stringify(stored(data)), { imageChars: 0 })).toEqual([shown('')]);
    }

    const later = (data: string) => ({ type: 'user', uuid: 'u1', message: { role: 'user', content: [image(data)] } });
    const [first, second] = ['a'.repeat(60), 'b'.repeat(60)];
    const text = jsonl([stored(first), later(second)]);
    expect(await load('queued-first', text, { imageChars: 100 })).toEqual([shown(first), later('')]);
    expect(await load('queued-first', text, { imageChars: 120 })).toEqual([shown(first), later(second)]);
  });

  it('counts the images in the background of a new subagent, which no message shows', async () => {
    const background = (data: string) => ({
      type: 'attachment', uuid: 'b1', attachment: { type: 'queued_command', prompt: [image(data)], forwardedIntent: { kind: 'user' } },
    });
    for (const data of ['a'.repeat(40), 'a'.repeat(5000)]) {
      const events = await load('background', JSON.stringify(background(data)), { imageChars: 0 });
      expect(JSON.stringify(events)).not.toContain(data);
    }
    const later = (data: string) => ({ type: 'user', uuid: 'u1', message: { role: 'user', content: [image(data)] } });
    const second = 'b'.repeat(60);
    const text = jsonl([background('a'.repeat(60)), later(second)]);
    expect((await load('background-first', text, { imageChars: 100 })).at(-1)).toEqual(later(''));
    expect((await load('background-first', text, { imageChars: 120 })).at(-1)).toEqual(later(second));
  });

  const LONG = 'iVBORw0KGgo'.repeat(400);
  const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: `JVBERi0${LONG}` } };
  const message = (uuid: string, content: unknown) => ({ type: 'user', uuid, message: { role: 'user', content } });
  const result = (content: unknown) => ({ type: 'tool_result', tool_use_id: 't1', content });

  const longData = (served: string) => [
    message('in-message', [{ type: 'text', text: 'see' }, image(served), image(served, 'image/webp')]),
    message('in-result', [result([image(served), result([image(served, 'image/gif')])])]),
    message('data-before-type', [{ source: { data: served, media_type: 'image/jpeg', type: 'base64' }, type: 'image' }]),
    message('next-to-kept-data', [image(served), pdf, image(served), result([pdf, image(served)])]),
    message('not-served', [image(LONG, 'image/svg+xml'), image(LONG, 'image/bmp')]),
    message('not-base64', [{ type: 'image', source: { type: 'file', media_type: 'image/png', data: LONG } }]),
    message('no-media-type', [{ type: 'image', source: { type: 'base64', data: LONG } }]),
    {
      type: 'assistant', uuid: 'tool-input',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'Upload', input: { data: LONG, parts: [image(LONG)], rows: [{ data: 'caf\u00e9 '.repeat(500) }] } }],
      },
    },
    {
      type: 'assistant', uuid: 'escaped-input',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't2', name: 'Write', input: { data: `${LONG}"\\\n{"data":"${LONG}"}`, after: { data: `\\${LONG}\\` } } }],
      },
    },
    { type: 'system', uuid: 'top-level', data: LONG },
  ];
  // Every record also holds the copy that never comes back.
  const storedLongData = jsonl(longData(LONG).map((e) => ({ ...e, toolUseResult: { data: LONG, file: pdf, image: image(LONG) } })));

  it('empties only the served images, whatever other long `data` a record holds', async () => {
    for (const imageChars of [0, 1]) {
      expect(await load('long-data', storedLongData, { imageChars }), `imageChars ${imageChars}`).toEqual(longData(''));
    }
    expect(await load('long-data', storedLongData)).toEqual(longData(LONG));
  });

  it('keeps the other long `data` after an image has used up the limit exactly', async () => {
    const first = message('first', [image(LONG)]);
    const events = await load('used-up', `${JSON.stringify(first)}\n${storedLongData}`, { imageChars: LONG.length });
    expect(events).toEqual([first, ...longData('')]);
  });

  it('empties a served image whose base64 has escaped slashes', async () => {
    const line = JSON.stringify(message('slashes', [image(`/9j/${LONG}`, 'image/jpeg'), pdf])).replaceAll('/', '\\/');
    expect(line).toContain('"data":"\\/9j');
    expect(await load('slashes', line, { imageChars: 0 })).toEqual([message('slashes', [image('', 'image/jpeg'), pdf])]);
  });
});

describe('Claude Code loadSession and record types', () => {
  const MODES = [undefined, { imageChars: 0 }, { imageChars: 100 }];

  it('skips a record that names no type of the thread, and reads a queued prompt as a user record', async () => {
    const queued = { type: 'attachment', uuid: 'q1', attachment: { type: 'queued_command', prompt: 'and this' } };
    const skipped = [
      { type: 'queue-operation', operation: 'enqueue', content: 'and this' },
      { type: 'attachment', uuid: 'a1', attachment: { type: 'todo_reminder', content: [{ type: 'text', text: 'x' }] } },
      { attachment: { type: 'file' }, uuid: 'a2', type: 'attachment' },
      { type: 'a-type-of-a-later-version', userType: 'user', role: 'assistant' },
    ];
    const text = jsonl([skipped[0]!, event('u1'), skipped[1]!, queued, skipped[2]!, event('u2'), skipped[3]!]);
    for (const opts of MODES) expect(await load('skipped', text, opts)).toEqual([event('u1'), event('q1', 'and this'), event('u2')]);
  });

  it('reads a record whose own type comes after nested ones', async () => {
    const events = [
      { message: { type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'X', input: { type: 'object' } }] }, uuid: 'a1', type: 'assistant' },
      { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }] }] }, uuid: 'u1', type: 'user' },
      { compactMetadata: { type: 'auto' }, subtype: 'compact_boundary', uuid: 's1', type: 'system' },
    ];
    for (const opts of MODES) expect(await load('type-last', jsonl(events), opts)).toEqual(events);
  });

  it('reads JSON written with spaces after the colons', async () => {
    const events = (data: string) => [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'see' }, image(data)] } },
      { message: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, uuid: 'a1', type: 'assistant' },
      { type: 'system', uuid: 's1', subtype: 'compact_boundary' },
    ];
    const long = 'a'.repeat(5000);
    const text = events(long).map((e) => JSON.stringify(e, null, 1).replace(/\n\s*/g, ' ')).join('\n');
    expect(text).toContain('"type": "user"');
    expect(await load('spaced', text)).toEqual(events(long));
    expect(await load('spaced', text, { imageChars: 0 })).toEqual(events(''));
  });
});

describe('Claude Code loadSession across read chunks', () => {
  describe.each(CHUNK_MODES)('with $mode', ({ opts, chunk }) => {
    it.each([
      ['the newline is the last byte of a chunk', chunk - 1, '\n'],
      ['the newline is the first byte of a chunk', chunk, '\n'],
      ['a chunk ends between CR and LF', chunk - 1, '\r\n'],
      ['a line is longer than two chunks', 2 * chunk + 10, '\n'],
    ])('keeps every event when %s', async (_name, firstLineBytes, eol) => {
      const events = [eventOfSize('first', firstLineBytes), event('second', 'two'), event('last', 'three')];
      const read = await load('edges', events.map((e) => JSON.stringify(e)).join(eol) + eol, opts);
      expect(read.map((e) => 'uuid' in e && e.uuid)).toEqual(['first', 'second', 'last']);
      expect(read).toEqual(events);
    });

    it('keeps the events around a long image and a PDF that a chunk boundary cuts', async () => {
      const data = 'iVBORw0KGgo'.repeat(400);
      const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: `JVBERi0${data}` } };
      const media = (png: string) => ({ type: 'user', uuid: 'media', message: { role: 'user', content: [image(png), pdf] } });
      const line = JSON.stringify(media(data));
      const [png, pdfAt] = [line.indexOf('iVBOR'), line.indexOf('JVBERi0')];
      const cuts = [png - 5, png, png + 2000, png + data.length, png + data.length + 1, pdfAt - 1, pdfAt + 2000];
      for (const cut of cuts) {
        const first = eventOfSize('first', chunk - 1 - cut);
        const read = await load('media', jsonl([first, media(data), event('next')]), opts);
        expect(read.slice(1), `cut at ${cut}`).toEqual([media(opts ? '' : data), event('next')]);
        expect(read[0]).toEqual(first);
      }
    });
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
