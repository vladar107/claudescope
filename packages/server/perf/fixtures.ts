import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export interface CorpusOptions {
  projects: number;
  sessionsPerProject: number;
  eventsPerSession: number;
  largeSessions: number;
  largeSessionEvents: number;
  toolRatio: number;
  thinkingRatio: number;
  seed: number;
}

export interface CorpusInfo {
  totalEvents: number;
  totalBytes: number;
  sessionIds: string[];
  largeSessionId: string;
  largeSessionFile: string;
  searchTerm: string;
}

export const SEARCH_TERM = 'xyzzysentinel';
const MODELS = ['claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-4-5'];
const FILLER =
  'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ms = (base: number, step: number) => new Date(base + step * 1000).toISOString();

function buildSession(
  rng: () => number,
  sessionId: string,
  cwd: string,
  targetEvents: number,
  opts: CorpusOptions,
  withSubagent: boolean,
): unknown[] {
  const base = { sessionId, cwd, gitBranch: 'main', version: '2.1.0' };
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const events: unknown[] = [{ type: 'ai-title', sessionId, aiTitle: `Session ${sessionId}` }];
  let step = 0;
  let n = 0;
  let prev: string | null = null;
  let toolSeq = 0;

  const uuid = (tag: string) => `${sessionId}-${tag}-${n}`;

  while (n < targetEvents) {
    const uId = uuid('u');
    events.push({
      ...base,
      type: 'user',
      uuid: uId,
      parentUuid: prev,
      timestamp: ms(t0, step++),
      isSidechain: false,
      message: { role: 'user', content: `${FILLER} request ${n}` },
    });
    prev = uId;
    n++;
    if (n >= targetEvents) break;

    const aId = uuid('a');
    const model = MODELS[Math.floor(rng() * MODELS.length)];
    const wantsTool = rng() < opts.toolRatio;
    const content: unknown[] = [];
    if (rng() < opts.thinkingRatio) {
      content.push({ type: 'thinking', thinking: '', signature: 's' });
    }
    const term = rng() < 0.5 ? ` ${SEARCH_TERM}` : '';
    content.push({ type: 'text', text: `${FILLER} reply ${n}${term}` });

    let toolId: string | null = null;
    if (wantsTool) {
      toolId = `tu-${sessionId}-${toolSeq++}`;
      content.push({ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'ls -la' } });
    }
    events.push({
      ...base,
      type: 'assistant',
      uuid: aId,
      parentUuid: prev,
      timestamp: ms(t0, step++),
      isSidechain: false,
      message: {
        role: 'assistant',
        model,
        content,
        usage: {
          input_tokens: 100 + Math.floor(rng() * 4000),
          output_tokens: 50 + Math.floor(rng() * 1500),
          cache_read_input_tokens: Math.floor(rng() * 8000),
          cache_creation_input_tokens: Math.floor(rng() * 2000),
        },
      },
    });
    prev = aId;
    n++;

    if (toolId && n < targetEvents) {
      const rId = uuid('r');
      events.push({
        ...base,
        type: 'user',
        uuid: rId,
        parentUuid: prev,
        timestamp: ms(t0, step++),
        isSidechain: false,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'ok' }] },
      });
      prev = rId;
      n++;
    }
  }

  if (withSubagent) {
    const aId = uuid('a');
    events.push({
      ...base,
      type: 'assistant',
      uuid: aId,
      parentUuid: prev,
      timestamp: ms(t0, step++),
      isSidechain: false,
      message: {
        role: 'assistant',
        model: MODELS[0],
        content: [
          {
            type: 'tool_use',
            id: `tu-agent-${sessionId}`,
            name: 'Agent',
            input: { description: `explore ${sessionId}`, subagent_type: 'Explore' },
          },
        ],
        usage: { input_tokens: 30, output_tokens: 10 },
      },
    });
  }
  return events;
}

const jsonl = (events: unknown[]): string =>
  events.map((e) => JSON.stringify(e)).join('\n') + '\n';

export function generateCorpus(projectsDir: string, opts: CorpusOptions): CorpusInfo {
  const rng = mulberry32(opts.seed);
  const sessionIds: string[] = [];
  let totalEvents = 0;
  let totalBytes = 0;

  const writeSession = (
    projDir: string,
    cwd: string,
    sessionId: string,
    targetEvents: number,
    withSubagent: boolean,
  ): string => {
    const events = buildSession(rng, sessionId, cwd, targetEvents, opts, withSubagent);
    const file = join(projDir, `${sessionId}.jsonl`);
    const content = jsonl(events);
    writeFileSync(file, content);
    totalBytes += Buffer.byteLength(content);
    totalEvents += events.length;
    sessionIds.push(sessionId);

    if (withSubagent) {
      const subDir = join(projDir, sessionId, 'subagents');
      mkdirSync(subDir, { recursive: true });
      const subEvents = [
        { sessionId, cwd, isSidechain: true, type: 'user', uuid: `${sessionId}-su`, parentUuid: null, agentId: 'aaaa', timestamp: '2026-01-01T11:00:00.000Z', message: { role: 'user', content: 'explore please' } },
        { sessionId, cwd, isSidechain: true, type: 'assistant', uuid: `${sessionId}-sa`, parentUuid: `${sessionId}-su`, agentId: 'aaaa', timestamp: '2026-01-01T11:00:05.000Z', message: { role: 'assistant', model: MODELS[0], content: [{ type: 'text', text: `${FILLER} explored` }], usage: { input_tokens: 40, output_tokens: 20 } } },
      ];
      const subContent = jsonl(subEvents);
      writeFileSync(join(subDir, 'agent-aaaa.jsonl'), subContent);
      writeFileSync(join(subDir, 'agent-aaaa.meta.json'), JSON.stringify({ agentType: 'Explore', description: `explore ${sessionId}` }));
      totalBytes += Buffer.byteLength(subContent);
      totalEvents += subEvents.length;
    }
    return file;
  };

  for (let p = 0; p < opts.projects; p++) {
    const projDir = join(projectsDir, `enc-proj${p}`);
    const cwd = `/tmp/perf/proj${p}`;
    mkdirSync(projDir, { recursive: true });
    for (let s = 0; s < opts.sessionsPerProject; s++) {
      const id = `s${p}_${String(s).padStart(4, '0')}`;
      writeSession(projDir, cwd, id, opts.eventsPerSession, s % 5 === 0);
    }
  }

  const largeDir = join(projectsDir, 'enc-projLarge');
  mkdirSync(largeDir, { recursive: true });
  const largeCwd = '/tmp/perf/projLarge';
  let largeSessionId = '';
  let largeSessionFile = '';
  for (let i = 0; i < opts.largeSessions; i++) {
    const id = `s_large_${i}`;
    const file = writeSession(largeDir, largeCwd, id, opts.largeSessionEvents, true);
    if (i === 0) {
      largeSessionId = id;
      largeSessionFile = file;
    }
  }

  return { totalEvents, totalBytes, sessionIds, largeSessionId, largeSessionFile, searchTerm: SEARCH_TERM };
}

export interface ScreenshotSessionOptions {
  sessionId: string;
  /** Approximate size of the main transcript. */
  mainBytes: number;
  /** Approximate size of each subagent transcript. */
  subagentBytes: number[];
  /** Base64 characters of one screenshot. Real transcripts average about 280,000. */
  imageChars: number;
}

export interface ScreenshotSessionInfo {
  sessionId: string;
  mainFile: string;
  files: string[];
  totalBytes: number;
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function screenshotData(rng: () => number, chars: number): string {
  let block = '';
  for (let i = 0; i < 4096; i++) block += BASE64[Math.floor(rng() * 64)];
  return block.repeat(Math.ceil(chars / block.length)).slice(0, chars);
}

// A browser-automation session: nearly all bytes are screenshots, and `toolUseResult` repeats each one.
function writeScreenshotTranscript(
  file: string,
  targetBytes: number,
  data: string,
  base: Record<string, unknown>,
  prefix: string,
  agentCalls: string[],
): number {
  const fd = openSync(file, 'w');
  const t0 = Date.parse('2026-02-01T00:00:00.000Z');
  let bytes = 0;
  let step = 0;
  let prev: string | null = null;
  const write = (type: 'user' | 'assistant', message: unknown, extra: Record<string, unknown> = {}): void => {
    const uuid = `${prefix}-${step}`;
    const line = JSON.stringify({ ...base, type, uuid, parentUuid: prev, timestamp: ms(t0, step++), message, ...extra }) + '\n';
    bytes += writeSync(fd, line);
    prev = uuid;
  };
  const usage = { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 800 };
  const call = (id: string, name: string, input: unknown): void =>
    write('assistant', { role: 'assistant', model: MODELS[0], id: `msg-${prefix}-${step}`, content: [{ type: 'tool_use', id, name, input }], usage });

  write('user', { role: 'user', content: `${FILLER} open the page and check it` });
  for (const description of agentCalls) {
    const id = `tu-${prefix}-agent-${step}`;
    call(id, 'Agent', { description, subagent_type: 'general-purpose', prompt: description });
    write('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] });
  }
  for (let turn = 0; bytes < targetBytes; turn++) {
    const shotId = `tu-${prefix}-shot-${turn}`;
    call(shotId, 'mcp__browser__screenshot', { tab: 1 });
    const image = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }];
    write(
      'user',
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: shotId, content: image }] },
      { toolUseResult: image },
    );
    if (turn % 4 === 0) {
      const editId = `tu-${prefix}-edit-${turn}`;
      call(editId, 'Edit', { file_path: `/tmp/perf/shots/page-${turn % 7}.ts`, old_string: `v${turn}`, new_string: `v${turn + 1}` });
      write('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: editId, content: 'The file has been updated.' }] });
    }
    write('assistant', { role: 'assistant', model: MODELS[0], id: `msg-${prefix}-${step}`, content: [{ type: 'text', text: `${FILLER} step ${turn}` }], usage });
  }
  closeSync(fd);
  return bytes;
}

export function generateScreenshotSession(projectsDir: string, opts: ScreenshotSessionOptions): ScreenshotSessionInfo {
  const rng = mulberry32(4321);
  const data = screenshotData(rng, opts.imageChars);
  const projDir = join(projectsDir, 'enc-projShots');
  const subDir = join(projDir, opts.sessionId, 'subagents');
  mkdirSync(subDir, { recursive: true });
  const cwd = '/tmp/perf/shots';
  const base = { sessionId: opts.sessionId, cwd, gitBranch: 'main', version: '2.1.0' };
  const descriptions = opts.subagentBytes.map((_, i) => `check the page in browser ${i}`);

  const mainFile = join(projDir, `${opts.sessionId}.jsonl`);
  const files = [mainFile];
  let totalBytes = writeScreenshotTranscript(mainFile, opts.mainBytes, data, { ...base, isSidechain: false }, `${opts.sessionId}-m`, descriptions);
  opts.subagentBytes.forEach((size, i) => {
    const agentId = `shot${String(i).padStart(4, '0')}`;
    const file = join(subDir, `agent-${agentId}.jsonl`);
    totalBytes += writeScreenshotTranscript(file, size, data, { ...base, isSidechain: true, agentId }, `${opts.sessionId}-s${i}`, []);
    writeFileSync(join(subDir, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: descriptions[i] }));
    files.push(file);
  });
  return { sessionId: opts.sessionId, mainFile, files, totalBytes };
}
