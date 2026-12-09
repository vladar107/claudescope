/**
 * Shared setup for sync push tests: a sandbox with a real index, the push
 * keys, a fake S3 bucket per test, and synthetic sessions to push.
 *
 * Imports nothing from `src/` at load time that reads the state paths:
 * {@link uploadHarness} calls `sandboxEnv` first and imports the server
 * modules after it. Call it at the top level of a test file, before that
 * file's own dynamic imports of server modules.
 */

import { afterAll, afterEach } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { startFakeS3, type FakeRequest, type FakeS3 } from './fake-s3.js';
import { FREEHAND_T0, bashCall, modelCall, requestOf, writeFreehandSession } from './freehand-fixture.js';
import { jsonl } from './helpers.js';
import {
  SYNCED_AGENTS,
  sandboxEnv,
  writeAgentSession,
  writeCodexSubagentPair,
  type Sandbox,
  type SyncedAgent,
} from './mirror-fixture.js';
import { requireManifest } from './sync-bucket-reader.js';
import type { KdfParams, SyncKeys } from '../src/sync/envelope.js';
import type { Manifest } from '../src/sync/format.js';
import type { S3Client } from '../src/sync/s3.js';
import type { PushOptions, PushResult } from '../src/sync/upload.js';

export const hex = (n = 4): string => randomBytes(n).toString('hex');
export const relTo = (root: string, path: string): string => relative(root, path).split(sep).join('/');

/** The scrypt floor parameters: cheap, and valid for the envelope. */
export const floorKdf = (): KdfParams => ({
  kdf: 'scrypt',
  N: 2 ** 15,
  r: 8,
  p: 1,
  salt: randomBytes(16).toString('base64'),
});

export const writes = (reqs: FakeRequest[]): FakeRequest[] =>
  reqs.filter((r) => r.method === 'PUT' || r.method === 'DELETE');
export const isSegmentPut = (r: FakeRequest): boolean => r.method === 'PUT' && !!r.key?.includes('/seg/');
/** A PUT of a machine's manifest (tests push from one machine). */
export const isManifestPut = (r: FakeRequest): boolean =>
  r.method === 'PUT' && /^v1\/machines\/[^/]+\/manifest$/.test(r.key ?? '');
export const segmentPuts = (reqs: FakeRequest[]): FakeRequest[] => reqs.filter(isSegmentPut);

export interface Bucket {
  fake: FakeS3;
  client: S3Client;
  /** This bucket's push state file. */
  statePath: string;
  /** Push with the harness's client, keys, and clock; `extra` overrides any option. */
  push(projects: readonly string[], extra?: Partial<PushOptions>): Promise<PushResult>;
  manifest(): Manifest;
  /** Requests received since `mark()`. */
  since(): FakeRequest[];
  mark(): void;
}

export interface Project {
  cwd: string;
  sessionId: string;
  prompt: string;
  /** The transcript's absolute path. */
  path: string;
  /** Its manifest relPath under the Claude Code `projects` root. */
  relPath: string;
}

interface UploadHarness {
  box: Sandbox;
  keys: SyncKeys;
  /** The local machine id when the harness was made. */
  machineId: string;
  /** The clock pushes see; tests that care about time set `clock.now`. */
  clock: { now: number };
  /** A fresh fake S3 bucket, closed after the test; its unique name keeps its push state apart. */
  newBucket(opts?: { secretAccessKey?: string }): Promise<Bucket>;
  /** A client for `fake`, optionally signing with another secret. */
  clientFor(fake: FakeS3, secretAccessKey?: string): S3Client;
  /** A Claude Code session in a fresh project dir; call `reindex()` before pushing it. */
  newClaudeProject(label: string, cwd?: string): Project;
  /** A number no other project of this file has. */
  nextProjectNumber(): number;
}

/**
 * Sandbox the environment, derive the push keys from `passphrase`, and
 * register the cleanup hooks: open buckets close after each test; the index
 * connection and the sandbox go after the file.
 */
export async function uploadHarness(opts: { prefix: string; passphrase: string }): Promise<UploadHarness> {
  const box = sandboxEnv(opts.prefix);
  const { closeConnection } = await import('../src/db/duckdb.js');
  const { isReindexInFlight, reindex } = await import('../src/data/index.js');
  const { localMachine } = await import('../src/machine.js');
  const { S3Client } = await import('../src/sync/s3.js');
  const { deriveKeys } = await import('../src/sync/envelope.js');
  const { pushOnce } = await import('../src/sync/upload.js');
  const { uploadStatePath } = await import('../src/sync/upload-state.js');

  const keys = await deriveKeys(opts.passphrase, floorKdf());
  const machineId = localMachine().id;
  const clock = { now: Date.parse('2026-06-01T12:00:00.000Z') };
  const openBuckets: FakeS3[] = [];
  let bucketCount = 0;
  let projectCount = 0;

  afterEach(async () => {
    await Promise.all(openBuckets.splice(0).map((f) => f.close()));
  });
  afterAll(async () => {
    // A pull starts an index pass that nothing awaits. Closing DuckDB under it
    // frees the instance mid-query, which kills the worker on Windows.
    while (isReindexInFlight()) await reindex().catch(() => {});
    await closeConnection();
    rmSync(box.work, { recursive: true, force: true });
  });

  const clientFor = (fake: FakeS3, secretAccessKey = fake.secretAccessKey): S3Client =>
    new S3Client({
      endpoint: fake.endpoint,
      region: fake.region,
      bucket: fake.bucket,
      accessKeyId: fake.accessKeyId,
      secretAccessKey,
      pathStyle: true,
    });

  return {
    box,
    keys,
    machineId,
    clock,
    clientFor,
    nextProjectNumber: () => ++projectCount,
    async newBucket(bucketOpts = {}) {
      const fake = await startFakeS3({ bucket: `upload-test-${++bucketCount}`, ...bucketOpts });
      openBuckets.push(fake);
      const client = clientFor(fake);
      const target = { endpoint: fake.endpoint, bucket: fake.bucket };
      let from = 0;
      return {
        fake,
        client,
        statePath: uploadStatePath(target, machineId),
        push: (projects, extra = {}) =>
          pushOnce({ client, keys, target, projects, now: () => clock.now, ...extra }),
        manifest: () => requireManifest(fake, keys, machineId),
        since: () => fake.requests.slice(from),
        mark: () => {
          from = fake.requests.length;
        },
      };
    },
    newClaudeProject(label, cwd) {
      const n = ++projectCount;
      cwd ??= `/tmp/upload-${label}-${n}`;
      const sessionId = randomUUID();
      const prompt = `prompt-${label}-${n}-${hex()}`;
      const path = writeAgentSession('claude-code', box.localRoots['claude-code'], { sessionId, cwd, prompt });
      return { cwd, sessionId, prompt, path, relPath: relTo(box.localRoots['claude-code'], path) };
    },
  };
}

/**
 * User turn number `n` (2 and up; 1 is the fixture's own prompt) of `p`'s
 * session, as a JSONL line. The same `n` gives the same bytes.
 */
export function extraTurn(p: Project, n: number, text = `follow-up ${n}`): string {
  return jsonl([
    {
      type: 'user',
      sessionId: p.sessionId,
      cwd: p.cwd,
      isSidechain: false,
      uuid: `${p.sessionId}-u${n}`,
      parentUuid: `${p.sessionId}-a1`,
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 1, 0) + n * 1000).toISOString(),
      message: { role: 'user', content: text },
    },
  ]);
}

// Clear of the small numbers tests pass to extraTurn themselves.
let turnCount = 100;

/** A user turn of `p`'s session that no other call returns; `text` defaults to a unique follow-up. */
export const nextTurn = (p: Project, text?: string): string => extraTurn(p, ++turnCount, text);

/**
 * One session of `agent` with every side file its format has, its prompt in
 * each of them. `files` is what an upload of it must carry (transcripts and
 * companions; the filtered shared files are on top).
 */
interface FullSession {
  agent: SyncedAgent;
  id: string;
  cwd: string;
  prompt: string;
  files: string[];
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

export function writeFullSession(agent: SyncedAgent, root: string, label: string): FullSession {
  const id = agent === 'junie' ? `session-${randomUUID()}` : randomUUID();
  const cwd = `/tmp/matrix-${label}-${agent}-${hex()}`;
  const prompt = `${label}-prompt-${hex(6)}`;
  const files: string[] = [];
  const at = (s: number) => `2026-06-01T10:00:${String(s).padStart(2, '0')}.000Z`;
  switch (agent) {
    case 'claude-code': {
      const main = writeAgentSession(agent, root, { sessionId: id, cwd, prompt });
      const subDir = join(dirname(main), id, 'subagents');
      mkdirSync(subDir, { recursive: true });
      const sub = join(subDir, 'agent-x1.jsonl');
      writeFileSync(
        sub,
        jsonl([
          {
            type: 'user',
            sessionId: id,
            cwd,
            isSidechain: true,
            uuid: `${id}-s1`,
            parentUuid: null,
            timestamp: at(2),
            message: { role: 'user', content: `sub ${prompt}` },
          },
        ]),
      );
      const meta = join(subDir, 'agent-x1.meta.json');
      writeFileSync(meta, JSON.stringify({ agentType: 'Explore', description: `scan ${prompt}` }));
      // Not read by the connector, so never uploaded.
      mkdirSync(join(dirname(main), id, 'tool-results'), { recursive: true });
      writeFileSync(join(dirname(main), id, 'tool-results', 'out.txt'), `raw ${prompt}`);
      files.push(main, sub, meta);
      break;
    }
    case 'codex': {
      const { parent, child } = writeCodexSubagentPair(root, { parentId: id, childId: `${id}-child`, cwd });
      appendFileSync(
        parent,
        jsonl([
          {
            type: 'response_item',
            timestamp: at(10),
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
          },
        ]),
      );
      files.push(parent, child);
      break;
    }
    case 'junie':
      files.push(writeAgentSession(agent, root, { sessionId: id, cwd, prompt }));
      break;
    case 'pi': {
      const main = writeAgentSession(agent, root, { sessionId: id, cwd, prompt });
      const runDir = join(dirname(main), basename(main, '.jsonl'), 'run-x', 'run-1');
      mkdirSync(runDir, { recursive: true });
      const child = join(runDir, 'session.jsonl');
      writeFileSync(
        child,
        jsonl([
          { type: 'session', version: 3, id: `${id}-run`, timestamp: at(3), cwd },
          {
            type: 'message',
            id: `${id}-r1`,
            parentId: null,
            timestamp: at(4),
            message: { role: 'user', content: [{ type: 'text', text: `run ${prompt}` }] },
          },
        ]),
      );
      files.push(main, child);
      break;
    }
    case 'copilot': {
      const file = writeAgentSession(agent, root, { sessionId: id, cwd, prompt });
      const dir = dirname(file);
      appendFileSync(
        file,
        jsonl([
          {
            type: 'user.message',
            data: {
              content: 'see [📷 shot.png]',
              attachments: [{ type: 'file', displayName: 'shot.png', path: '/var/tmp/gone.png' }],
            },
            id: `${id}-img`,
            timestamp: at(9),
            parentId: null,
          },
        ]),
      );
      mkdirSync(join(dir, 'files'), { recursive: true });
      const shot = join(dir, 'files', 'shot.png');
      writeFileSync(shot, Buffer.concat([PNG, Buffer.from(prompt)]));
      // Session-scoped memory beside the screenshots: never read, never uploaded.
      writeFileSync(join(dir, 'files', 'notes.md'), `notes ${prompt}`);
      files.push(file, join(dir, 'workspace.yaml'), shot);
      break;
    }
    case 'grok': {
      const chat = writeAgentSession(agent, root, { sessionId: id, cwd, prompt });
      const dir = dirname(chat);
      const updates = join(dir, 'updates.jsonl');
      writeFileSync(
        updates,
        jsonl([
          {
            params: {
              update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 100, outputTokens: 50 } },
              _meta: { agentTimestampMs: Date.parse(at(5)) },
            },
          },
        ]),
      );
      const childId = `${id}-child`;
      const childDir = join(dirname(dir), childId);
      mkdirSync(childDir, { recursive: true });
      const childChat = join(childDir, 'chat_history.jsonl');
      writeFileSync(
        childChat,
        jsonl([
          { type: 'user', prompt_index: 0, content: [{ type: 'text', text: `child ${prompt}` }] },
          { type: 'assistant', content: 'child done', model_id: 'grok-4.5' },
        ]),
      );
      const childSummary = join(childDir, 'summary.json');
      writeFileSync(
        childSummary,
        JSON.stringify({ info: { id: childId, cwd }, session_kind: 'subagent', created_at: at(2) }),
      );
      const meta = join(dir, 'subagents', childId, 'meta.json');
      mkdirSync(dirname(meta), { recursive: true });
      writeFileSync(
        meta,
        JSON.stringify({ child_session_id: childId, subagent_type: 'explore', description: `child ${prompt}` }),
      );
      files.push(chat, join(dir, 'summary.json'), updates, meta, childChat, childSummary);
      break;
    }
    case 'antigravity': {
      const file = writeAgentSession(agent, root, { sessionId: id, cwd, prompt });
      const convDir = join(root, 'brain', id);
      appendFileSync(
        file,
        jsonl([
          {
            step_index: 2,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: at(2),
            content:
              '<USER_REQUEST>\nlook\n</USER_REQUEST>\n' +
              `- /home/someone/.gemini/antigravity-cli/brain/${id}/uploaded_media_x.png`,
          },
        ]),
      );
      const image = join(convDir, 'uploaded_media_x.png');
      writeFileSync(image, Buffer.concat([PNG, Buffer.from(prompt)]));
      writeFileSync(join(convDir, 'uploaded_media_unlisted.png'), PNG);
      files.push(file, image);
      break;
    }
    case 'freehand': {
      // A headless run (its task in task.md) that a person later sent an image to.
      const journal = writeFreehandSession(
        root,
        id,
        [
          modelCall(1, requestOf(id, 1)),
          ...bashCall(2, 1, 'ls', { sessionsDir: '/home/someone/.freehand/sessions', id, file: 't001_c1.txt' }),
          { ts: FREEHAND_T0 + 3, turn: 2, kind: 'user', text: 'look', images: 1 },
          modelCall(4, requestOf(id, 2)),
          { ts: FREEHAND_T0 + 5, turn: 2, kind: 'assistant', text: 'done' },
        ],
        {
          info: { cwd, project: cwd, interactive: false },
          task: prompt,
          outputs: { 't001_c1.txt': `$ ls\nout ${prompt}\n` },
          images: { '0001.png': Buffer.concat([PNG, Buffer.from(prompt)]) },
        },
      );
      const dir = dirname(dirname(journal));
      // The model's own trimmed copy of its context: never read, never uploaded.
      writeFileSync(join(dir, 'transcript.json'), JSON.stringify({ prompt }));
      files.push(
        journal,
        join(dir, 'session.json'),
        join(dir, 'task.md'),
        join(dir, 'log', 'outputs', 't001_c1.txt'),
        join(dir, 'images', '0001.png'),
      );
      break;
    }
  }
  return { agent, id, cwd, prompt, files };
}

/** Per synced connector: a session in an opted project and one in a project never opted in. */
type Matrix = Map<SyncedAgent, { opted: FullSession; never: FullSession }>;

/** Write the {@link Matrix} sessions into `box`'s local roots; index them before pushing. */
export function writeMatrix(box: Sandbox): Matrix {
  const matrix: Matrix = new Map();
  for (const agent of SYNCED_AGENTS) {
    const root = box.localRoots[agent];
    matrix.set(agent, { opted: writeFullSession(agent, root, 'opted'), never: writeFullSession(agent, root, 'never') });
  }
  return matrix;
}
