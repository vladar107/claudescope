import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { writeSummaries } from './antigravity-summaries-fixture.js';
import { addNames, namesFile } from './codex-names-fixture.js';
import { jsonl } from './helpers.js';
import {
  DEFAULT_ROOT,
  SYNCED_AGENTS,
  mirrorRoot,
  sandboxEnv,
  writeAgentSession,
  writeCodexSubagentPair,
  writeMirrorMachine,
  type SyncedAgent,
} from './mirror-fixture.js';
import { FREEHAND_T0, bashCall, modelCall, requestOf, writeFreehandSession } from './freehand-fixture.js';

const box = sandboxEnv('claudescope-syncfiles-');

const { reindex } = await import('../src/data/indexing/index.js');
const { closeConnection, getConnection, queryRows } = await import('../src/db/duckdb.js');
const { connectors } = await import('../src/connectors/registry.js');
type SourceRoot = import('../src/connectors/types.js').SourceRoot;
type AgentConnector = import('../src/connectors/types.js').AgentConnector;

const MACHINE = randomUUID();
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

interface Fixture {
  id: string;
  cwd: string;
  transcripts: string[];
  companions: Map<string, string[]>;
}

const idOf = (agent: SyncedAgent, which: 'a' | 'b'): string => `${which}${which}${which}-${agent}-session`;
const cwdOf = (agent: SyncedAgent, which: 'a' | 'b'): string => `/tmp/proj-${which}-${agent}`;

function writeFixture(agent: SyncedAgent, root: string, which: 'a' | 'b'): Fixture {
  const id = idOf(agent, which);
  const cwd = cwdOf(agent, which);
  const companions = new Map<string, string[]>();
  switch (agent) {
    case 'claude-code': {
      const main = writeAgentSession(agent, root, { sessionId: id, cwd });
      const subDir = join(dirname(main), id, 'subagents');
      mkdirSync(subDir, { recursive: true });
      const sub = join(subDir, `agent-${which}1.jsonl`);
      writeFileSync(
        sub,
        jsonl([
          { type: 'user', sessionId: id, cwd, isSidechain: true, uuid: `${id}-s1`, parentUuid: null, timestamp: '2026-06-01T10:00:02.000Z', message: { role: 'user', content: `scan ${which}` } },
        ]),
      );
      const meta = join(subDir, `agent-${which}1.meta.json`);
      writeFileSync(meta, JSON.stringify({ agentType: 'Explore', description: `scan ${which}` }));
      mkdirSync(join(dirname(main), id, 'tool-results'), { recursive: true });
      writeFileSync(join(dirname(main), id, 'tool-results', 'out.txt'), 'raw tool output');
      companions.set(sub, [meta]);
      return { id, cwd, transcripts: [main, sub], companions };
    }
    case 'codex': {
      addNames(root, [id, `Title ${which}`]);
      if (which === 'a') {
        const { parent, child } = writeCodexSubagentPair(root, { parentId: id, childId: `${id}-child`, cwd });
        return { id, cwd, transcripts: [parent, child], companions };
      }
      return { id, cwd, transcripts: [writeAgentSession(agent, root, { sessionId: id, cwd })], companions };
    }
    case 'junie': {
      const file = writeAgentSession(agent, root, { sessionId: id, cwd });
      return { id, cwd, transcripts: [file], companions };
    }
    case 'pi': {
      const main = writeAgentSession(agent, root, { sessionId: id, cwd });
      const runDir = join(dirname(main), basename(main, '.jsonl'), `run-${which}`, 'run-1');
      mkdirSync(runDir, { recursive: true });
      const child = join(runDir, 'session.jsonl');
      writeFileSync(
        child,
        jsonl([
          { type: 'session', version: 3, id: `${id}-run`, timestamp: '2026-06-01T10:00:03.000Z', cwd },
          { type: 'message', id: `${id}-r1`, parentId: null, timestamp: '2026-06-01T10:00:04.000Z', message: { role: 'user', content: [{ type: 'text', text: `run ${which}` }] } },
        ]),
      );
      return { id, cwd, transcripts: [main, child], companions };
    }
    case 'copilot': {
      const file = writeAgentSession(agent, root, { sessionId: id, cwd });
      const dir = dirname(file);
      appendFileSync(
        file,
        jsonl([
          {
            type: 'user.message',
            data: { content: `see [📷 shot-${which}.png]`, attachments: [{ type: 'file', displayName: `shot-${which}.png`, path: '/var/tmp/gone.png' }] },
            id: `${id}-img`,
            timestamp: '2026-06-01T10:00:09.000Z',
            parentId: null,
          },
        ]),
      );
      mkdirSync(join(dir, 'files'), { recursive: true });
      const shot = join(dir, 'files', `shot-${which}.png`);
      writeFileSync(shot, PNG);
      writeFileSync(join(dir, 'files', 'notes.md'), 'private notes');
      companions.set(file, [join(dir, 'workspace.yaml'), shot]);
      return { id, cwd, transcripts: [file], companions };
    }
    case 'grok': {
      const chat = writeAgentSession(agent, root, { sessionId: id, cwd });
      const dir = dirname(chat);
      const updates = join(dir, 'updates.jsonl');
      writeFileSync(
        updates,
        jsonl([
          { params: { update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 100, outputTokens: 50 } }, _meta: { agentTimestampMs: Date.parse('2026-06-01T10:00:05.000Z') } } },
        ]),
      );
      const childId = `${id}-child`;
      const childDir = join(dirname(dir), childId);
      mkdirSync(childDir, { recursive: true });
      const childChat = join(childDir, 'chat_history.jsonl');
      writeFileSync(childChat, jsonl([{ type: 'user', prompt_index: 0, content: [{ type: 'text', text: 'child task' }] }, { type: 'assistant', content: 'child done', model_id: 'grok-4.5' }]));
      const childSummary = join(childDir, 'summary.json');
      writeFileSync(childSummary, JSON.stringify({ info: { id: childId, cwd }, session_kind: 'subagent', created_at: '2026-06-01T10:00:02.000Z' }));
      const meta = join(dir, 'subagents', childId, 'meta.json');
      mkdirSync(dirname(meta), { recursive: true });
      writeFileSync(meta, JSON.stringify({ child_session_id: childId, subagent_type: 'explore', description: 'child task' }));
      companions.set(chat, [join(dir, 'summary.json'), updates, meta]);
      companions.set(childChat, [childSummary]);
      return { id, cwd, transcripts: [chat, childChat], companions };
    }
    case 'antigravity': {
      const file = writeAgentSession(agent, root, { sessionId: id, cwd });
      const convDir = join(root, 'brain', id);
      appendFileSync(
        file,
        jsonl([
          {
            step_index: 2,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-06-01T10:00:02.000Z',
            content: `<USER_REQUEST>\nlook\n</USER_REQUEST>\n- /home/someone/.gemini/antigravity-cli/brain/${id}/uploaded_media_${which}.png`,
            media: [{ mime_type: 'image/png', uri: `/home/someone/.gemini/antigravity-cli/brain/${id}/.user_uploaded/upload_${which}.png` }],
          },
        ]),
      );
      const image = join(convDir, `uploaded_media_${which}.png`);
      writeFileSync(image, PNG);
      writeFileSync(join(convDir, 'uploaded_media_unlisted.png'), PNG);
      const upload = join(convDir, '.user_uploaded', `upload_${which}.png`);
      mkdirSync(dirname(upload), { recursive: true });
      writeFileSync(upload, PNG);
      writeSummaries(root, [{ id, title: `Title ${which}`, workspace: [cwd], content: `text of ${id}` }]);
      companions.set(file, [image, upload]);
      return { id, cwd, transcripts: [file], companions };
    }
    case 'freehand': {
      const journal = writeFreehandSession(
        root,
        id,
        [
          modelCall(1, requestOf(id, 1)),
          ...bashCall(2, 1, `ls ${which}`, { sessionsDir: '/home/someone/.freehand/sessions', id, file: 't001_c1.txt' }),
          { ts: FREEHAND_T0 + 3, turn: 2, kind: 'user', text: 'look', images: 1 },
          modelCall(4, requestOf(id, 2)),
          { ts: FREEHAND_T0 + 5, turn: 2, kind: 'assistant', text: 'done' },
        ],
        {
          info: { cwd, project: cwd, interactive: false },
          task: `task ${which}`,
          outputs: { 't001_c1.txt': `$ ls ${which}\nlisting ${which}\n` },
          images: { '0001.png': PNG },
        },
      );
      const dir = dirname(dirname(journal));
      writeFileSync(join(dir, 'transcript.json'), '{}');
      companions.set(journal, [
        join(dir, 'session.json'),
        join(dir, 'task.md'),
        join(dir, 'log', 'outputs', 't001_c1.txt'),
        join(dir, 'images', '0001.png'),
      ]);
      return { id, cwd, transcripts: [journal], companions };
    }
  }
}

const sourceRoots = new Map<SyncedAgent, SourceRoot>();
const fixtures = new Map<SyncedAgent, { a: Fixture; b: Fixture }>();
const mirrored = new Map<SyncedAgent, string[]>();
const connectorOf = (agent: string): AgentConnector => connectors.find((c) => c.id === agent)!;
const sorted = (xs: Iterable<string>): string[] => [...xs].sort();
/** What an upload filters: the shared file, or the text that stands for a file that must stay here. */
const sharedText = (agent: SyncedAgent, path: string): string =>
  connectorOf(agent).sync!.madeShared?.(path, sourceRoots.get(agent)!)?.text() ?? readFileSync(path, 'utf8');

beforeAll(() => {
  for (const agent of SYNCED_AGENTS) {
    const root = { name: DEFAULT_ROOT[agent], path: join(box.work, 'source', agent, DEFAULT_ROOT[agent]) };
    mkdirSync(root.path, { recursive: true });
    sourceRoots.set(agent, root);
    const a = writeFixture(agent, root.path, 'a');
    const b = writeFixture(agent, root.path, 'b');
    fixtures.set(agent, { a, b });
  }
  for (const shared of [
    join(sourceRoots.get('junie')!.path, 'index.jsonl'),
    join(sourceRoots.get('antigravity')!.path, 'history.jsonl'),
    namesFile(sourceRoots.get('codex')!.path),
  ]) {
    appendFileSync(shared, `{"sessionId": "${idOf('junie', 'a')}", "torn\n[1,2]\n"just a string"\n{"projectDir": "/tmp/orphan"}\n{"sessionId": 7, "conversationId": 7, "id": 7}\n`);
  }
});

afterAll(async () => {
  await closeConnection();
  rmSync(box.work, { recursive: true, force: true });
});

describe('registry', () => {
  it('gives the sync hook to exactly the synced connectors', () => {
    const synced = connectors.filter((c) => c.sync).map((c) => c.id);
    expect(synced.sort()).toEqual([...SYNCED_AGENTS].sort());
  });
});

describe.each(SYNCED_AGENTS)('%s sync files', (agent) => {
  const hook = () => connectorOf(agent).sync!;
  const root = () => sourceRoots.get(agent)!;

  it("names exactly the session's own side files as companions", () => {
    const { a, b } = fixtures.get(agent)!;
    for (const f of [a, b]) {
      for (const t of f.transcripts) {
        expect(sorted(hook().companions(t, root())), relative(root().path, t)).toEqual(sorted(f.companions.get(t) ?? []));
      }
    }
  });

  it('filters every shared file down to the selected session', () => {
    const { a, b } = fixtures.get(agent)!;
    const shared = hook().sharedFiles(root());
    const expected: Partial<Record<SyncedAgent, string[]>> = {
      codex: ['session_index.jsonl'],
      junie: ['index.jsonl'],
      antigravity: ['history.jsonl', 'conversation_summaries.jsonl'],
    };
    expect(shared.map((p) => relative(root().path, p))).toEqual(expected[agent] ?? []);
    for (const path of shared) {
      const content = sharedText(agent, path);
      expect(content).toContain(b.id);
      const out = hook().filterShared(path, content, a.transcripts, root());
      expect(out).not.toContain(b.id);
      expect(out).not.toContain(b.cwd);
      expect(out).not.toContain('/tmp/orphan');
      const lines = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.length).toBe(1);
      expect(lines[0]!.sessionId ?? lines[0]!.conversationId ?? lines[0]!.id).toBe(a.id);
      expect(hook().filterShared(path, content, [], root())).toBe('');
      expect(hook().filterShared(path, content, b.transcripts.map((t) => t.replace(root().path, join(box.work, 'elsewhere'))), root())).toBe('');
      expect(hook().filterShared(join(root().path, 'other.jsonl'), content, a.transcripts, root())).toBe('');
    }
  });
});

describe('companion containment', () => {
  it.skipIf(process.platform === 'win32')('never names a symlink that leaves the session dir', () => {
    const { a } = fixtures.get('copilot')!;
    const outside = join(box.work, 'secret.png');
    writeFileSync(outside, PNG);
    const filesDir = join(dirname(a.transcripts[0]!), 'files');
    const link = join(filesDir, 'linked.png');
    symlinkSync(outside, link);
    appendFileSync(
      a.transcripts[0]!,
      jsonl([{ type: 'user.message', data: { content: 'x', attachments: [{ type: 'file', displayName: 'linked.png' }] }, id: 'x', timestamp: '2026-06-01T10:00:10.000Z', parentId: null }]),
    );
    try {
      expect(connectorOf('copilot').sync!.companions(a.transcripts[0]!, sourceRoots.get('copilot')!)).not.toContain(link);
    } finally {
      rmSync(link);
      const lines = readFileSync(a.transcripts[0]!, 'utf8').split('\n').filter(Boolean);
      writeFileSync(a.transcripts[0]!, lines.slice(0, -1).join('\n') + '\n');
    }
  });
});

describe.skipIf(process.platform === 'win32')('antigravity companion containment', () => {
  function conversation(name: string): { transcript: string; uploads: string } {
    const id = randomUUID();
    const convDir = join(box.work, 'containment', 'antigravity', 'brain', id);
    const transcript = join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl');
    mkdirSync(dirname(transcript), { recursive: true });
    const listed = `/home/someone/.gemini/antigravity-cli/brain/${id}/.user_uploaded/${name}`;
    writeFileSync(
      transcript,
      jsonl([{ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>\nx\n</USER_REQUEST>\n- ${listed}`, media: [{ uri: listed }] }]),
    );
    return { transcript, uploads: join(convDir, '.user_uploaded') };
  }
  const companions = (transcript: string): string[] =>
    connectorOf('antigravity').sync!.companions(transcript, sourceRoots.get('antigravity')!);

  it('never names a symlinked file in .user_uploaded/ that leaves the conversation dir', () => {
    const outside = join(box.work, 'ag-secret.png');
    writeFileSync(outside, PNG);
    const { transcript, uploads } = conversation('linked.png');
    mkdirSync(uploads);
    symlinkSync(outside, join(uploads, 'linked.png'));
    expect(companions(transcript)).toEqual([]);
  });

  it('never names a file under a .user_uploaded/ dir symlinked outside the conversation dir', () => {
    const outsideDir = join(box.work, 'ag-outside-uploads');
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, 'shot.png'), PNG);
    const { transcript, uploads } = conversation('shot.png');
    symlinkSync(outsideDir, uploads);
    expect(companions(transcript)).toEqual([]);
  });
});

describe('a mirror built from the upload', () => {
  beforeAll(async () => {
    writeMirrorMachine(box.mirrorDir, MACHINE, { id: MACHINE, name: 'other-box' });
    for (const agent of SYNCED_AGENTS) {
      const hook = connectorOf(agent).sync!;
      const src = sourceRoots.get(agent)!;
      const dst = mirrorRoot(box.mirrorDir, MACHINE, agent, src.name);
      const { a } = fixtures.get(agent)!;
      const copy = (from: string): string => {
        const to = join(dst, relative(src.path, from));
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(from, to);
        return to;
      };
      const transcripts: string[] = [];
      for (const t of a.transcripts) {
        transcripts.push(copy(t));
        for (const c of hook.companions(t, src)) copy(c);
      }
      for (const shared of hook.sharedFiles(src)) {
        const to = join(dst, relative(src.path, shared));
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, hook.filterShared(shared, sharedText(agent, shared), a.transcripts, src));
      }
      mirrored.set(agent, transcripts);
    }
    await reindex();
  });

  it.each(SYNCED_AGENTS)('%s: loads the session exactly as the source root does', async (agent) => {
    const { a } = fixtures.get(agent)!;
    const connector = connectorOf(agent);
    const native = await connector.loadSession(a.id, a.transcripts, { resolveImages: true });
    const mirror = await connector.loadSession(a.id, mirrored.get(agent)!, { resolveImages: true });
    expect(mirror).toEqual(native);
    expect(JSON.stringify(mirror)).not.toContain(fixtures.get(agent)!.b.id);
    if (agent === 'freehand') {
      expect(JSON.stringify(mirror)).toContain('listing a');
      expect(JSON.stringify(mirror)).toContain(PNG.toString('base64').slice(0, 16));
    }
  });

  it.each(SYNCED_AGENTS)('%s: indexes the session with its cwd, and nothing of the other one', async (agent) => {
    const { a } = fixtures.get(agent)!;
    const rows = await queryRows(
      await getConnection(),
      `SELECT id, cwd, title, machine_id, total_tokens FROM sessions WHERE connector_id = '${agent}'`,
    );
    expect(rows.map((r) => r.id)).toEqual([a.id]);
    expect(rows[0]!.cwd).toBe(a.cwd);
    expect(rows[0]!.machine_id).toBe(MACHINE);
    if (agent === 'grok') expect(Number(rows[0]!.total_tokens)).toBe(150);
    if (agent === 'antigravity' || agent === 'codex') expect(rows[0]!.title).toBe('Title a');
  });
});
