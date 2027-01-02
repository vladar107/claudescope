import { describe, expect, it } from 'vitest';
import { readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reload, type Row } from './index-upgrade-fixture.js';
import { writeMirrorMachine } from './mirror-fixture.js';
import { jsonl, ts } from './helpers.js';
import {
  M1, app, work, clock, world, file, touch, write, put, append, grow, reply, prompt, queued, title, custom, pr, start, restart, contentsOf,
  freshBuild, passReads, pass, uuidsOf, useAddedLinesWorlds,
} from './read-added-lines-fixture.js';

useAddedLinesWorlds();

describe('a transcript that only grew', () => {
  it('is read from where the last load ended, also after a restart', async () => {
    put(file('a'), [title('Same title'), pr(7), prompt('a', 'a-1', 'first words'), reply('a', 'a-2', { call: 'split', out: 3 })]);
    await start();
    expect(world.reads).toEqual(expect.arrayContaining(['a', 'other']));

    grow(file('a'), title('Same title'), pr(7), reply('a', 'a-3', { call: 'split', out: 9, edit: '/tmp/proj/a.ts' }));
    await pass(['ai-title', 'pr-link', 'a-3']);
    expect(await app.rows(`SELECT title, pr_url, output_tokens FROM sessions WHERE id = 'a'`)).toEqual([
      { title: 'Same title', pr_url: 'https://github.com/acme/app/pull/7', output_tokens: 9 },
    ]);

    await restart();
    grow(file('a'), reply('a', 'a-4', { extra: { forkedFrom: { sessionId: 'z', messageUuid: 'z-1' } } }));
    await pass(['a-4']);

    grow(file('a'), reply('b', 'b-1', { edit: '/tmp/proj/b.ts' }));
    await pass(['b-1']);
  });

  it('has the prompts that were typed while the agent worked, and its title from the first one', async () => {
    put(file('a'), [reply('a', 'a-1', { edit: '/tmp/proj/a.ts' })]);
    await start();
    grow(file('a'), queued('a', 'q-1', 'sharpen the compass'), queued('a', 'q-none', null), { ...queued('a', 'q-text', 'x'), attachment: 'x' });
    await pass(['q-1', 'q-none', 'q-text']);
    grow(file('a'), queued('a', 'q-background', 'earlier words', { forwardedIntent: {} }), queued('a', 'q-2', [{ type: 'text', text: 'and the needle' }]), reply('a', 'a-2'));
    await pass(['q-background', 'q-2', 'a-2']);
    expect(await app.rows(`SELECT uuid, role, text_content FROM events WHERE session_id = 'a' AND role = 'user' ORDER BY uuid`)).toEqual([
      { uuid: 'q-1', role: 'user', text_content: 'sharpen the compass' }, { uuid: 'q-2', role: 'user', text_content: 'and the needle' },
    ]);
    expect(await app.rows(`SELECT title, message_count FROM sessions WHERE id = 'a'`)).toEqual([{ title: 'sharpen the compass', message_count: 4 }]);
  });

  it('keeps a line that is repeated with the same uuid, as a full read does', async () => {
    const line = reply('a', 'a-1');
    put(file('a'), [line]);
    await start();
    grow(file('a'), line, reply('a', 'a-2'));
    await passReads(['a-1', 'a-2']);
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-1', 'a-2']);
    const [index, built] = [await contentsOf(app), await freshBuild()];
    for (const table of ['events', 'sessions', 'files']) expect(index[table]).toEqual(built[table]);
  });

  it('updates the size of its session when only lines without an event were added, or none', async () => {
    put(file('a'), [prompt('a', 'a-1', 'no billed call')]);
    await start();
    grow(file('a'), { type: 'file-history-snapshot', messageId: 'x', snapshot: {} });
    await pass(['file-history-snapshot']);
    expect(await app.rows(`SELECT size_bytes FROM sessions WHERE id = 'a'`)).toEqual([{ size_bytes: readFileSync(file('a')).length }]);
    touch(file('a'));
    await pass([]);
    append(file('a'), '{"type":"user","uu\n\n\0\0\0\n' + jsonl([reply('a', 'a-2')]));
    await pass(['a-2']);
  });

  it('was empty before', async () => {
    write(file('a'), '');
    await start();
    grow(file('a'), prompt('a', 'a-1', 'first words'), title('A title'));
    await app.reindex();
    grow(file('a'), reply('a', 'a-2'));
    await pass(['a-2']);
    expect(await app.rows(`SELECT title, message_count FROM sessions WHERE id = 'a'`)).toEqual([{ title: 'A title', message_count: 2 }]);
  });
});

describe('a last line that is not finished', () => {
  const [head, tail] = ((): [Buffer, Buffer] => {
    // Longer than the 1 MB pieces the file is read in, and cut inside a character.
    const line = Buffer.from(jsonl([reply('a', 'a-long', { text: `${'é'.repeat(900_000)} needle` })]));
    const cut = line.indexOf('é') + 1_200_001;
    return [line.subarray(0, cut), line.subarray(cut)];
  })();

  it('is indexed once, when it is complete', async () => {
    put(file('a'), [reply('a', 'a-1')]);
    await start();
    append(file('a'), Buffer.concat([Buffer.from(jsonl([reply('a', 'a-2')])), head]));
    await pass(['a-2']);
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-2']);
    append(file('a'), Buffer.concat([tail, Buffer.from(jsonl([reply('a', 'a-3')]))]));
    await pass(['a-long', 'a-3']);
    expect(await app.rows(`SELECT uuid, length(text_content) AS n FROM events WHERE session_id = 'a' ORDER BY uuid`)).toEqual([
      { uuid: 'a-1', n: 9 }, { uuid: 'a-2', n: 9 }, { uuid: 'a-3', n: 9 }, { uuid: 'a-long', n: 900_007 },
    ]);
  });

  it('is indexed once, when it was there at the first load', async () => {
    write(file('a'), Buffer.concat([Buffer.from(jsonl([reply('a', 'a-1')])), head]));
    await start();
    expect(await uuidsOf('a')).toEqual(['a-1']);
    append(file('a'), tail);
    await app.reindex();
    grow(file('a'), reply('a', 'a-2'));
    await pass(['a-2']);
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-2', 'a-long']);
  });

  it('is read with the whole file when only its newline is missing', async () => {
    put(file('a'), [reply('a', 'a-1')]);
    await start();
    append(file('a'), jsonl([reply('a', 'a-2')]).trimEnd());
    await pass('a');
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-2']);
    append(file('a'), '\n' + jsonl([reply('a', 'a-3')]));
    await pass('a');
    grow(file('a'), reply('a', 'a-4'));
    await pass(['a-4']);
    expect(await uuidsOf('a')).toEqual(['a-1', 'a-2', 'a-3', 'a-4']);
  });
});

describe('a transcript is read in full', () => {
  const lines = (): string[] => readFileSync(file('a'), 'utf8').split('\n').slice(0, -1);
  const replaceSecond = (): string => [lines()[0], lines()[1]!.replaceAll('a-1', 'a-X'), ...lines().slice(2), ''].join('\n');
  const setRate = (input: number): void => {
    const path = join(work, 'home', 'pricing.json');
    const pricing = JSON.parse(readFileSync(new URL('../pricing.json', import.meta.url), 'utf8')) as { models: Record<string, object> };
    pricing.models['claude-opus-4-8'] = { input, output: 3, cacheWrite: 0, cacheRead: 0 };
    writeFileSync(path, JSON.stringify(pricing));
    touch(path);
  };
  const more = (): object => reply('a', 'a-9');

  // A read of the added lines first is allowed where only their content tells that they are not enough.
  it.each<[string, () => void | Promise<void>, string[]?]>([
    ['it was rewritten', () => put(file('a'), [prompt('a', 'b-1', 'other words'), reply('a', 'b-2'), reply('a', 'b-3'), reply('a', 'b-4'), reply('a', 'b-5'), title('A title'), pr(7)])],
    ['it was cut off', () => { truncateSync(file('a'), Buffer.byteLength(lines().slice(0, 3).join('\n')) + 1); touch(file('a')); }],
    ['it was cut off and grew past its old end', () => {
      write(file('a'), lines().slice(0, 3).join('\n') + '\n' + jsonl([reply('a', 'a-long', { text: 'x'.repeat(5_000) }), more()]));
    }],
    ['an earlier line was replaced by one of the same length', () => write(file('a'), replaceSecond())],
    ['an earlier line was replaced by one of the same length and lines were added', () => write(file('a'), replaceSecond() + jsonl([more()]))],
    ['the title changed', () => grow(file('a'), title('New title')), ['ai-title']],
    ['a custom title arrived', () => grow(file('a'), more(), custom('My name')), ['a-9', 'custom-title']],
    ['another PR link arrived', () => grow(file('a'), pr(8)), ['pr-link']],
    ['a smaller PR link arrived', () => grow(file('a'), pr(6), more()), ['pr-link', 'a-9']],
    ['a compaction mark arrived', () => grow(file('a'), { type: 'system', subtype: 'compact_boundary', sessionId: 'a', uuid: 'c-1', isSidechain: false, timestamp: ts(9), compactMetadata: { trigger: 'auto', preTokens: 100 } }), ['c-1']],
    ['a compaction summary arrived', () => grow(file('a'), prompt('a', 'c-2', 'summary', { isCompactSummary: true })), ['c-2']],
    ['the rate of its model changed', () => { setRate(77); grow(file('a'), more()); }],
    ['another version of the app loaded it', async () => {
      grow(file('a'), title('New title'));
      await app.run(`UPDATE files SET mtime_ms = ${(1000 + clock) * 1000}, size_bytes = ${readFileSync(file('a')).length} WHERE session_id = 'a'`);
      await app.run(`UPDATE titles SET title = 'New title' WHERE session_id = 'a'`);
      grow(file('a'), more());
    }],
    ['another version of the app stopped after deleting its events', async () => {
      await app.run(`DELETE FROM events WHERE session_id = 'a'`);
      grow(file('a'), more());
    }],
  ])('when %s', async (_, change, tried) => {
    put(file('a'), [title('A title'), prompt('a', 'a-1', 'words of a-1'), reply('a', 'a-2'), pr(7)]);
    await start();
    grow(file('a'), reply('a', 'a-3'));
    await pass(['a-3']);

    await change();
    await pass(...(tried ? [tried] : []), 'a');
    grow(file('a'), reply('a', 'a-10'));
    await pass(['a-10']);
  });

  it('when a custom title is cleared, which brings the earlier title back', async () => {
    put(file('a'), [title('Auto title'), prompt('a', 'a-1', 'words'), custom('My name')]);
    await start();
    const shown = (): Promise<Row[]> => app.rows(`SELECT title FROM sessions WHERE id = 'a'`);
    grow(file('a'), title('My name'), reply('a', 'a-2'));
    await pass(['ai-title', 'a-2']);
    grow(file('a'), title('Auto title'));
    await pass(['ai-title'], 'a');
    expect(await shown()).toEqual([{ title: 'My name' }]);
    grow(file('a'), custom(''));
    await pass(['custom-title'], 'a');
    expect(await shown()).toEqual([{ title: 'Auto title' }]);
  });

  it.each([
    ['grew', (path: string) => grow(path, reply('a', 'a-2'))],
    ['had a line replaced', (path: string) => write(path, readFileSync(path, 'utf8').replaceAll('a-1', 'a-X'))],
  ])('again when it %s while it was read', async (_, change) => {
    put(file('a'), [reply('a', 'a-1')]);
    world.whileReading = () => {
      if (world.reads.at(-1) !== 'a') return;
      world.whileReading = () => {};
      change(file('a'));
    };
    await start();
    grow(file('a'), reply('a', 'a-3'));
    await pass('a');
    grow(file('a'), reply('a', 'a-4'));
    await pass(['a-4']);
  });

  it.each(['schema', 'connector revision'])('when a change of the %s marked it outdated, whether or not it grew', async (what) => {
    put(file('a'), [reply('a', 'a-1')]);
    put(file('b'), [reply('b', 'b-1')]);
    await start();
    grow(file('a'), reply('a', 'a-2'));
    grow(file('b'), reply('b', 'b-2'));
    world.reads = [];
    await app.reindex();
    expect(world.reads).toEqual(expect.arrayContaining([['a-2'], ['b-2']]));

    await app.run(`UPDATE events SET text_content = 'old rows'`);
    if (what === 'schema') await app.run(`UPDATE meta SET value = 'another-version' WHERE key = 'schema_signature'`);
    else world.revision = 2;
    await restart();
    grow(file('a'), reply('a', 'a-3'));
    world.reads = [];
    await app.reindex();
    expect(world.reads).toEqual(['a']);
    await reload(app);
    expect([...world.reads].sort()).toEqual(['a', 'b', 'other']);
    expect(await contentsOf(app)).toEqual(await freshBuild());
    grow(file('b'), reply('b', 'b-3'));
    await pass(['b-3']);
  });
});

describe('a session that another machine also has', () => {
  it('stays complete when its copies grow, displace each other and go', async () => {
    writeMirrorMachine(join(work, 'home', 'mirror'), M1);
    const [local, remote] = [file('s'), file('s', M1)];
    put(remote, [title('Remote title', 's'), reply('s', 's-1'), reply('r', 'r-1')]);
    await start();
    grow(remote, reply('s', 's-2'));
    await pass(['s-2']);

    // The local copy takes the session from the remote one, which was read up to its end.
    put(local, [title('Local title', 's'), reply('s', 's-1')]);
    await pass('s');
    expect(await uuidsOf('s')).toEqual(['s-1']);
    grow(remote, reply('s', 's-3'), reply('r', 'r-2'));
    await pass('s');
    grow(remote, reply('r', 'r-3'));
    await pass('s');
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1'], ['r-1', 'r-2', 'r-3']]);

    // Added lines take a session of the remote copy, or leave one to the local copy.
    grow(local, reply('r', 'r-local'));
    await pass(['r-local'], 's');
    put(file('t', M1), [reply('t', 't-1')]);
    await pass('t');
    grow(file('t', M1), reply('s', 's-late'));
    await pass(['s-late'], 't');
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1'], ['r-local']]);

    rmSync(local);
    grow(remote, reply('s', 's-4'));
    await app.reindex();
    expect(await contentsOf(app)).toEqual(await freshBuild());
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1', 's-2', 's-3', 's-4', 's-late'], ['r-1', 'r-2', 'r-3']]);
  });
});

describe('a file that another one displaces in the pass that loaded it', () => {
  it('is read in full when it grows, and gets its session back', async () => {
    writeMirrorMachine(join(work, 'home', 'mirror'), M1);
    const [local, remote] = [file('l'), file('r', M1)];
    put(local, [reply('l', 'l-1'), reply('s', 's-1')]);
    put(remote, [reply('r', 'r-1'), reply('s', 's-1'), reply('s', 's-2')]);
    await start();

    // As if the older version did not find session s in the local file. The remote file is newer, so it is reloaded first.
    await app.run(`DELETE FROM events WHERE session_id = 's'`);
    await app.run('DELETE FROM shadowed_sessions');
    await app.run(`UPDATE meta SET value = 'another-version' WHERE key = 'schema_signature'`);
    await restart();
    await app.reindex();
    await passReads('other', 'r', 'l');
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1'], ['r-1']]);

    grow(remote, reply('r', 'r-2'));
    await pass('r');
    rmSync(local);
    await app.reindex();
    expect([await uuidsOf('s'), await uuidsOf('r')]).toEqual([['s-1', 's-2'], ['r-1', 'r-2']]);
    expect(await contentsOf(app)).toEqual(await freshBuild());
  });
});
