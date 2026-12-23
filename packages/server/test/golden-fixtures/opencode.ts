import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ACME, atlasDir, clock, envDir, PNG_BASE64 } from './shared.js';

type Row = Record<string, unknown>;

const tool = (name: string, callID: string, state: Row): Row => ({
  type: 'tool', tool: name, callID, state: { status: 'completed', ...state },
});
const tokens = (input: number, output: number, reasoning: number, read: number, write: number): Row => ({
  input, output, reasoning, cache: { read, write },
});
const patch = (...lines: string[]): string => ['--- a', '+++ b', ...lines].join('\n');

export function writeOpencode(): void {
  const dir = envDir('OPENCODE_DATA_DIR');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `);
  let n = 0;
  const session = (id: string, directory: string, title: string, parent: string | null, start: string) => {
    const ms = (sec: number): number => Date.parse(clock(start)(sec));
    db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?)').run(id, directory, title, parent, ms(0), ms(60));
    return (sec: number, data: Row, parts: Row[]): void => {
      const mid = `msg_${String(++n).padStart(4, '0')}`;
      db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(mid, id, ms(sec), ms(sec), JSON.stringify({ ...data, time: { created: ms(sec) } }));
      parts.forEach((p, i) => {
        db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(`prt_${String(++n).padStart(4, '0')}`, mid, id, ms(sec) + i, ms(sec) + i, JSON.stringify(p));
      });
    };
  };
  const gpt = { role: 'assistant', modelID: 'gpt-5.4', providerID: 'openai' };

  const main = session('ses_main', ACME, 'Patch the client', null, '2026-07-11T16:00:00.000Z');
  main(1, { role: 'user' }, [
    { type: 'text', text: 'patch the client, see the screenshot' },
    { type: 'file', mime: 'image/png', filename: 'clipboard', url: `data:image/png;base64,${PNG_BASE64}` },
  ]);
  main(4, { ...gpt, tokens: tokens(900, 70, 30, 400, 20) }, [
    { type: 'reasoning', text: 'patch two files' },
    { type: 'text', text: 'Patching.' },
    tool('apply_patch', 'oc1', {
      input: { patchText: '*** Begin Patch' }, output: 'Success.',
      metadata: {
        files: [
          { filePath: `${ACME}/client.ts`, relativePath: 'client.ts', type: 'update', patch: patch('@@ -1,2 +1,2 @@', ' keep', '-old', '+new') },
          { filePath: `${ACME}/extra.ts`, relativePath: 'extra.ts', type: 'add', patch: patch('@@ -0,0 +1,2 @@', '+one', '+two') },
          { filePath: `${ACME}/gone.ts`, relativePath: 'gone.ts', type: 'delete', patch: patch('@@ -1,1 +0,0 @@', '-bye') },
        ],
      },
    }),
    tool('read', 'oc2', { input: { filePath: `${ACME}/client.ts` }, output: '<path>x</path>\n<content>\n1: keep\n</content>' }),
    tool('bash', 'oc3', { status: 'error', input: { command: 'bun test' }, error: 'sh: bun: command not found' }),
    tool('skill', 'oc4', { input: { name: 'now' }, output: '# now' }),
    tool('docs_search', 'oc5', { input: { q: 'client' }, output: 'found' }),
  ]);
  main(20, { ...gpt, tokens: tokens(100, 50, 0, 1300, 0) }, [
    tool('task', 'oc6', { input: { description: 'Map the caves', prompt: 'Map the caves.', subagent_type: 'scout' }, output: 'One cave.', metadata: { sessionId: 'ses_child' } }),
    tool('edit', 'oc7', { status: 'error', input: { filePath: 'x' }, error: 'The user rejected permission to use this specific tool call.' }),
    tool('bash', 'oc8', { status: 'running', input: { command: 'sleep 99' } }),
  ]);
  main(40, { role: 'assistant', modelID: 'qwen3', providerID: 'lmstudio', tokens: tokens(5000, 20, 0, 0, 0) }, [{ type: 'text', text: 'Patched the client.' }]);

  const child = session('ses_child', ACME, 'Map the caves (@scout subagent)', 'ses_main', '2026-07-11T16:00:22.000Z');
  child(0, { role: 'user' }, [{ type: 'text', text: 'Map the caves.' }]);
  child(3, { ...gpt, tokens: tokens(200, 15, 5, 0, 0) }, [
    { type: 'text', text: 'One cave.' },
    tool('bash', 'oc9', { input: { command: 'ls' }, output: 'cave.md' }),
  ]);

  // The only session whose directory exists on disk: it carries the project-level extensions.
  const atlas = session('ses_atlas', atlasDir(), '', null, '2026-07-16T07:30:00.000Z');
  atlas(0, { role: 'user' }, [{ type: 'text', text: 'draw the atlas' }]);
  atlas(5, { ...gpt, tokens: tokens(1000, 10, 0, 0, 0) }, [
    { type: 'text', text: 'Drawn.' },
    tool('skill', 'oc10', { input: { name: 'atlas-skill' }, output: '# atlas' }),
    tool('task', 'oc11', { input: { description: 'Survey', prompt: 'Survey.', subagent_type: 'surveyor' }, output: 'ok' }),
  ]);
  db.close();
}
