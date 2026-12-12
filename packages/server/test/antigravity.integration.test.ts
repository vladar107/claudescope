/**
 * Google Antigravity connector integration test.
 *
 * Builds the index from synthetic Antigravity transcripts (isolated temp
 * ANTIGRAVITY_CLI_DIR, other agents empty) and exercises the routes, verifying the
 * quirks that make this connector hard:
 *   - cwd is out-of-band (`history.jsonl`), with the `(unknown — Antigravity)`
 *     fallback for a conversation that has no history entry;
 *   - a subagent is a SEPARATE conversation, re-parented under its root session
 *     (so it never appears as its own session) and nested under the parent's
 *     `invoke_subagent` → canonical `Task` tool call (matched by description);
 *   - the subagent's own content is indexed (searchable) under the parent session;
 *   - plaintext `thinking` renders in full (unlike Codex/Copilot);
 *   - tool results are separate typed records correlated by order, and a result
 *     with no preceding call (implicit read) synthesizes a `Read`;
 *   - `write_to_file` → canonical `Write` (feeds Files-changed);
 *   - CLI `read_file` → `Read`; `write_file`/`edit_file` → `Write`/`Edit`/`MultiEdit`
 *     only when their `GENERIC` result is `DONE` without an `error`, else raw;
 *   - an uploaded `uploaded_media_*.png` → base64 ImageBlock, while a symlink
 *     escaping the conversation dir is refused (symlink-safe containment);
 *   - CLI uploads under `.user_uploaded/`, listed by bullet and/or `media[].uri`
 *     with another machine's (or a Windows) path, resolve locally, once per file;
 *   - CLI results are `GENERIC` records paired with their calls by position within
 *     one response, beside typed records; tool ids are derived per record;
 *   - `SYSTEM_MESSAGE` notices collapse as `<task-notification>` turns (never the
 *     title, still searchable), while a child's step-0 prompt stays plain text;
 *   - CLI flat-args `invoke_subagent` runs nest under their exact `Task` via the
 *     spawn result (any completion order, in progress, nested), else via the
 *     child's step-0 `sender=` when the parent transcript is present;
 *   - the `SYSTEM_MESSAGE` subagent summary renders; CHECKPOINT/CONVERSATION_HISTORY
 *     are dropped;
 *   - CLI responses carry per-response usage (totals, gemini-family cost, context
 *     from the last main-thread response); a transcript without it indexes at zero;
 *   - global memory read from the global rule files: `config/AGENTS.md`, a
 *     triggered `config/rules/*.md`, a symlinked duplicate once, and neither an
 *     untriggered rule nor the old `config/agents/AGENTS.md`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { jsonl } from './helpers.js';

const work = mkdtempSync(join(tmpdir(), 'claudescope-antigravity-'));
const geminiHome = join(work, 'gemini');
const cliDir = join(geminiHome, 'antigravity-cli');

process.env.ANTIGRAVITY_CLI_DIR = cliDir;
process.env.DUCKDB_PATH = join(work, 'index.duckdb');
process.env.CLAUDESCOPE_HOME = join(work, 'home');

// Real UUID-shaped ids: the parent↔child linkage is extracted from the transcript
// text via a UUID regex (`sender=`, "Conversation ID:"), so ids must look real.
const PARENT = '11111111-1111-1111-1111-111111111111';
const CHILD = '22222222-2222-2222-2222-222222222222';
const ORPHAN = '33333333-3333-3333-3333-333333333333';
/** A subagent of the subagent: linked from the CHILD's transcript, not the root's. */
const GRANDCHILD = '44444444-4444-4444-4444-444444444444';
/** A conversation with one real compaction CHECKPOINT. */
const COMPACT = '77777777-7777-7777-7777-777777777777';
/** A CLI conversation: GENERIC results, a step-less record, and system notices. */
const CLI = '88888888-8888-8888-8888-888888888888';
/** A conversation whose first record is a SYSTEM_MESSAGE from a conversation (a prompt). */
const PROMPTED = '99999999-9999-9999-9999-999999999999';
/** A sender that is a conversation (not a task), absent from the fixtures. */
const SENDER = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
/** A CLI conversation with no typed result records: every call is answered by a GENERIC. */
const CLI_ONLY = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
/** A CLI conversation of file reads and edits: confirmed, failed, backgrounded, unanswered. */
const EDITS = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
/** A CLI conversation whose responses carry token usage, with one subagent. */
const USAGE = '12121212-1212-1212-1212-121212121212';
const USAGE_CHILD = '12121212-0000-0000-0000-00000000000a';
/** Two usage-bearing responses in the same second, the later one past seq 9. */
const TIE = '13131313-1313-1313-1313-131313131313';
/** A CLI parent spawning three subagents with flat-args calls in one response. */
const FLAT_PARENT = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const FLAT_A = 'cccccccc-0000-0000-0000-00000000000a';
/** Spawns FLAT_GRAND with a flat-args call of its own. */
const FLAT_B = 'cccccccc-0000-0000-0000-00000000000b';
/** Still running: no completion notice in the parent. */
const FLAT_C = 'cccccccc-0000-0000-0000-00000000000c';
const FLAT_GRAND = 'cccccccc-0000-0000-0000-0000000000dd';
/** Two identical spawns; ids sort opposite to spawn order, so file order can't pair them. */
const FLAT_TWIN_HI = 'cccccccc-0000-0000-0000-0000000000f1';
const FLAT_TWIN_LO = 'cccccccc-0000-0000-0000-0000000000e1';
/** A CLI parent whose spawn results never arrived: children link by their step-0 sender. */
const STEP_PARENT = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const STEP_OWL = 'dddddddd-0000-0000-0000-00000000000a';
/** Two children with the same prompt, spawned by two identical calls. */
const STEP_TWIN_1 = 'dddddddd-0000-0000-0000-00000000000b';
const STEP_TWIN_2 = 'dddddddd-0000-0000-0000-00000000000c';
/** Children whose prompts share a first line; each server id sorts before its web sibling. */
const AUDIT_SERVER = 'dddddddd-0000-0000-0000-0000000000e1';
const AUDIT_WEB = 'dddddddd-0000-0000-0000-0000000000e2';
/** Same full prompt: REVIEW_LINT is linked by its spawn result, REVIEW_LOGIC's never arrived. */
const REVIEW_LOGIC = 'dddddddd-0000-0000-0000-0000000000f1';
const REVIEW_LINT = 'dddddddd-0000-0000-0000-0000000000f2';
/** Its spawn result is cut off inside the JSON, and its first record names no parent. */
const FLAT_TRUNC = 'cccccccc-0000-0000-0000-0000000000ee';
const AUDIT_PROMPT = { web: 'You are a code auditor.\nAudit packages/web.', server: 'You are a code auditor.\nAudit packages/server.' };
const REVIEW_PROMPT = 'You are a reviewer.\nReview the diff.';
const IMG_NAME = 'uploaded_media_0_1782909688549.png';
const IMG_ABS = join(cliDir, 'brain', PARENT, IMG_NAME);
// A poisoned upload: textually inside the conversation dir, but a symlink whose
// target lives outside it (the connector must refuse to inline it).
const EVIL_NAME = 'uploaded_media_1_1782909688550.png';
const EVIL_ABS = join(cliDir, 'brain', PARENT, EVIL_NAME);
const SECRET_ABS = join(work, 'outside-secret.png');
/** CLI uploads in `brain/<conv>/.user_uploaded/`, listed with paths from other machines. */
const UPLOADS = '55555555-5555-5555-5555-555555555555';
const UPLOADS_DIR = join(cliDir, 'brain', UPLOADS, '.user_uploaded');
/** A conversation whose `.user_uploaded/` is a symlink to a dir outside it. */
const LINKED = '66666666-6666-6666-6666-666666666666';
const OUTSIDE_UPLOADS = join(work, 'outside-uploads');
const otherHome = (conv: string, name: string): string =>
  `/home/other/.gemini/antigravity-cli/brain/${conv}/.user_uploaded/${name}`;

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const at = (s: number): string => `2026-07-01T12:00:${String(s).padStart(2, '0')}Z`;

/** One transcript_full.jsonl step record. */
const step = (
  stepIndex: number,
  source: string,
  type: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  step_index: stepIndex,
  source,
  type,
  status: 'DONE',
  created_at: at(stepIndex),
  ...extra,
});

/** Write `<cliDir>/brain/<conv>/.system_generated/logs/transcript_full.jsonl`. */
function writeTranscript(conv: string, records: unknown[]): void {
  const dir = join(cliDir, 'brain', conv, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'transcript_full.jsonl'), jsonl(records));
}

function writeFixtures(): void {
  // Parent: reads a dir, writes a file, spawns a research subagent, gets its
  // result back, then an implicit file view (a result with no preceding call).
  writeTranscript(PARENT, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', {
      content:
        '<USER_REQUEST>\nAnalyze my projects\n</USER_REQUEST>\n' +
        '<ADDITIONAL_METADATA>\nThe current local time is: 2026-07-01T14:00:00+02:00.\n\n' +
        `The user has uploaded 2 image(s):\n- ${IMG_ABS}\n- ${EVIL_ABS}\n</ADDITIONAL_METADATA>\n` +
        '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to ' +
        'Gemini 3.5 Flash (Medium). No need to comment on this change.\n</USER_SETTINGS_CHANGE>',
    }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', {
      thinking: 'Let me look around the workspace.',
      content: "I'll inspect the directory.",
      tool_calls: [
        { name: 'list_dir', args: { DirectoryPath: '/tmp/proj', toolAction: 'List', toolSummary: 'List' } },
      ],
    }),
    step(2, 'MODEL', 'LIST_DIRECTORY', {
      content: 'Created At: ...\n{"name":"a","isDir":true}\n{"name":"README.md"}',
    }),
    step(3, 'MODEL', 'PLANNER_RESPONSE', {
      content: 'Writing a summary file.',
      tool_calls: [
        {
          name: 'write_to_file',
          args: {
            TargetFile: '/tmp/proj/summary.md',
            CodeContent: '# Summary\nAll good.',
            Overwrite: true,
            ArtifactMetadata: { UserFacing: true, Summary: 'summary' },
          },
        },
      ],
    }),
    step(4, 'MODEL', 'CODE_ACTION', {
      content: 'Created file file:///tmp/proj/summary.md with requested content.',
    }),
    step(5, 'MODEL', 'PLANNER_RESPONSE', {
      content: 'Delegating research to a subagent.',
      tool_calls: [
        {
          name: 'invoke_subagent',
          args: {
            Subagents: [
              {
                Prompt: 'Inspect all subdirectories inside /tmp/proj.',
                Role: 'Codebase Explorer',
                TypeName: 'research',
                Workspace: 'inherit',
              },
            ],
            toolAction: 'Invoke',
            toolSummary: 'Invoke',
          },
        },
      ],
    }),
    step(6, 'MODEL', 'PLANNER_RESPONSE', {
      content: `I have started the \`research\` subagent (Conversation ID: \`${CHILD}\`) to inspect the projects.`,
    }),
    step(7, 'SYSTEM', 'SYSTEM_MESSAGE', {
      content:
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n' +
        `[Message] timestamp=${at(7)} sender=${CHILD} priority=MESSAGE_PRIORITY_HIGH ` +
        'content=### Workspace Summary\nProjects found: 3.',
    }),
    // Truncation scaffolding — must be dropped, never rendered.
    step(8, 'SYSTEM', 'CHECKPOINT', { content: '{{ CHECKPOINT 0 }} earlier turns truncated…' }),
    step(9, 'SYSTEM', 'CONVERSATION_HISTORY', {}),
    // A result record with no preceding call → synthesize a Read.
    step(10, 'MODEL', 'VIEW_FILE', {
      content: 'File Path: `file:///tmp/proj/README.md`\nTotal Lines: 3\n# Readme',
    }),
  ]);

  // Subagent: its own conversation (no history.jsonl entry). Reports back via
  // send_message; its result is the parent's SYSTEM_MESSAGE.
  writeTranscript(CHILD, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', {
      content: '<USER_REQUEST>\nInspect all subdirectories inside /tmp/proj.\n</USER_REQUEST>',
    }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', {
      thinking: 'Exploring the tree.',
      content: 'Found 3 projects.',
      // AbsolutePath is an empty string; the real path is in Path → firstStr must
      // fall through past '' (a plain ?? would not).
      tool_calls: [{ name: 'view_file', args: { AbsolutePath: '', Path: '/tmp/proj/a/README.md' } }],
    }),
    step(2, 'MODEL', 'VIEW_FILE', { content: 'File Path: `file:///tmp/proj/a/README.md`\n# A' }),
    // The subagent spawns one of its own: the prompt (and so the description the
    // grandchild is matched by) exists ONLY in this transcript.
    step(3, 'MODEL', 'PLANNER_RESPONSE', {
      content: 'Delegating the manifest read.',
      tool_calls: [
        {
          name: 'invoke_subagent',
          args: {
            Subagents: [
              { Prompt: 'Read the manifest in /tmp/proj.', Role: 'Reader', TypeName: 'read', Workspace: 'inherit' },
            ],
            toolAction: 'Invoke',
            toolSummary: 'Invoke',
          },
        },
      ],
    }),
    step(4, 'MODEL', 'PLANNER_RESPONSE', {
      content: `I have started the \`read\` subagent (Conversation ID: \`${GRANDCHILD}\`) to read the manifest.`,
    }),
    step(5, 'MODEL', 'PLANNER_RESPONSE', {
      content: 'Reporting back.',
      tool_calls: [
        { name: 'send_message', args: { ConversationId: PARENT, Message: '### Workspace Summary\nProjects found: 3.' } },
      ],
    }),
    step(6, 'MODEL', 'GENERIC', { content: `Message sent to "${PARENT}".` }),
    // A compaction inside a subagent: recorded, but never counted for the session.
    step(7, 'SYSTEM', 'CHECKPOINT', {
      content: '# Resuming from a compaction\n<summary>\nSUB SUMMARY\n</summary>',
      input_tokens: 10,
    }),
    // The boundary renders on the next turn, so give it one.
    step(8, 'MODEL', 'PLANNER_RESPONSE', { content: 'Resumed after compaction.' }),
  ]);

  const usage = (input: unknown, cacheRead: unknown, output: unknown) => ({
    model: 'gemini-x-test',
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: output,
  });
  writeTranscript(COMPACT, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nLong job\n</USER_REQUEST>' }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Working on it.', ...usage(80000, 15000, 500) }),
    step(2, 'SYSTEM', 'CHECKPOINT', {
      content:
        '\n# Resuming from a compaction\nEarlier context was condensed.\n<summary>\nSUMMARY TEXT\n</summary>\nMore.',
      input_tokens: 1000,
      cache_read_tokens: 5000,
      output_tokens: 200,
    }),
    step(3, 'SYSTEM', 'CHECKPOINT', { content: '' }),
    step(4, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nContinue\n</USER_REQUEST>' }),
    step(5, 'MODEL', 'PLANNER_RESPONSE', { content: 'Continuing.', ...usage(2500, 4000, 100) }),
  ]);

  const notice = (s: number, sender: string, body: string): Record<string, unknown> =>
    step(s, 'SYSTEM', 'SYSTEM_MESSAGE', {
      content:
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n' +
        `[Message] timestamp=${at(s)} sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}</SYSTEM_MESSAGE>`,
    });
  const generic = (s: number, out: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
    step(s, 'MODEL', 'GENERIC', { content: `Created At: ${at(s)}\nCompleted At: ${at(s)}\n${out}`, ...extra });
  const cliCall = (name: string, args: Record<string, unknown>) => ({ name, args });

  writeTranscript(CLI, [
    // First record, but from a task (not a conversation) → a notice, not a prompt.
    notice(0, `${CLI}/task-1`, `Task id "${CLI}/task-1" finished with result: zebrafinish done`),
    step(1, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nRun the CLI tools\n</USER_REQUEST>' }),
    // Three calls, two results: send_message stays open.
    step(2, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [
        cliCall('read_file', { Path: '/tmp/cli/a.txt' }),
        cliCall('run_command', { CommandLine: 'ls' }),
        cliCall('send_message', { Message: 'hi' }),
      ],
    }),
    generic(3, 'alpha contents'),
    generic(4, 'ls output', { status: 'RUNNING' }),
    // A typed-result call beside a GENERIC-result one.
    step(5, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [cliCall('view_file', { AbsolutePath: '/tmp/cli/b.txt' }), cliCall('run_command', { CommandLine: 'pwd' })],
    }),
    step(6, 'MODEL', 'VIEW_FILE', { content: 'File Path: `file:///tmp/cli/b.txt`\nbeta contents' }),
    generic(7, 'pwd output'),
    // No step_index: id from the file position.
    { source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: at(8), tool_calls: [cliCall('run_command', { CommandLine: 'whoami' })] },
    generic(9, 'whoami output', { error: 'permission denied' }),
    notice(10, `${CLI}/task-2`, `Task id "${CLI}/task-2" was canceled: wombatcancel`),
    notice(11, SENDER, 'quokkaresult from the subagent'),
    step(12, 'MODEL', 'PLANNER_RESPONSE', { content: 'All done.' }),
    // No open call → stays assistant text.
    generic(13, 'stray generic output'),
    // A repeated step_index, both with calls.
    step(14, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [cliCall('run_command', { CommandLine: 'date' })] }),
    step(14, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [cliCall('run_command', { CommandLine: 'uptime' })] }),
  ]);

  writeTranscript(CLI_ONLY, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nList and read\n</USER_REQUEST>' }),
    // list_dir has a typed record in the desktop format, but not in this file.
    step(1, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [cliCall('list_dir', { DirectoryPath: '/tmp/only' }), cliCall('read_file', { Path: '/tmp/only/x.txt' })],
    }),
    generic(2, 'dir listing'),
    generic(3, 'x contents'),
    step(4, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [cliCall('run_command', { CommandLine: 'false' })] }),
    step(5, 'MODEL', 'GENERIC', { status: 'ERROR', content: '', error: 'exit status 1: kiwifail' }),
    step(6, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [cliCall('run_command', { CommandLine: 'sleep 9' })] }),
    // A new user turn closes the open call; the late result can't attach across it.
    step(7, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nNever mind\n</USER_REQUEST>' }),
    generic(8, 'late sleep output'),
  ]);

  writeTranscript(EDITS, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nEdit the files\n</USER_REQUEST>' }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [
        cliCall('write_file', { Path: '/tmp/edits/new.ts', Content: 'a\nb\nc', Overwrite: false }),
        cliCall('edit_file', { Path: '/tmp/edits/one.ts', Target: 'old line', Replacement: 'new line\nextra line' }),
        cliCall('edit_file', {
          Path: '/tmp/edits/many.ts',
          Edits: [
            { Target: 'x1', Replacement: 'y1' },
            { Target: 'x2\nx3', Replacement: 'y2' },
          ],
        }),
      ],
    }),
    generic(2, 'Created file /tmp/edits/new.ts'),
    generic(3, 'Edited /tmp/edits/one.ts'),
    generic(4, 'Edited /tmp/edits/many.ts'),
    step(5, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [
        cliCall('edit_file', { Path: '/tmp/edits/failed.ts', Target: 'f', Replacement: 'g' }),
        cliCall('edit_file', { Path: '/tmp/edits/running.ts', Target: 'r', Replacement: 's' }),
        cliCall('edit_file', { Path: '/tmp/edits/unanswered.ts', Target: 'u', Replacement: 'v' }),
      ],
    }),
    step(6, 'MODEL', 'GENERIC', { status: 'ERROR', content: '', error: 'target not found: f' }),
    generic(7, 'still editing', { status: 'RUNNING' }),
    step(8, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [cliCall('read_file', { Path: '/home/x/.gemini/skills/foo/SKILL.md', StartLine: 3, EndLine: 12 })],
    }),
    generic(9, 'foo skill body'),
    // Lines that parse as JSON but are not records, and a call that is not an object.
    null,
    ['not', 'a', 'record'],
    step(10, 'MODEL', 'PLANNER_RESPONSE', { content: 'Null call.', tool_calls: [null] }),
    // Two edits, one result: positional pairing can't say which edit it answers.
    step(11, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [
        cliCall('edit_file', { Path: '/tmp/edits/partial-a.ts', Target: 'p', Replacement: 'q' }),
        cliCall('edit_file', { Path: '/tmp/edits/partial-b.ts', Target: 'p', Replacement: 'q' }),
      ],
    }),
    generic(12, 'Edited one of them'),
    step(13, 'MODEL', 'PLANNER_RESPONSE', { content: 'Edits finished.' }),
  ]);

  writeTranscript(PROMPTED, [
    // Sorts first (no step_index, file position 0) but is skipped: the prompt rule
    // keys on step_index 0, not on the first record.
    { source: 'SYSTEM', type: 'CONVERSATION_HISTORY', created_at: at(0) },
    notice(0, SENDER, 'Survey the ferns in /tmp/ferns.'),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Surveying.' }),
  ]);

  const spawn = (prompt: string, typeName: string) =>
    cliCall('invoke_subagent', { Prompt: prompt, Role: 'Surveyor', TypeName: typeName });
  // The real spawn result: two spaces after each colon, then more fields.
  const spawned = (s: number, child: string): Record<string, unknown> =>
    generic(
      s,
      'Created the following subagent:\n{\n' +
        `  "conversationId":  "${child}",\n` +
        `  "logAbsoluteUri":  "file:///home/other/.gemini/antigravity-cli/brain/${child}/.system_generated/logs/transcript.jsonl"\n}`,
    );

  writeTranscript(FLAT_PARENT, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nSurvey the house\n</USER_REQUEST>' }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [
        spawn('Map the north wing.', 'research'),
        spawn('Map the south wing.', 'explorer'),
        spawn('Map the attic.', 'climber'),
      ],
    }),
    spawned(2, FLAT_A),
    spawned(3, FLAT_B),
    spawned(4, FLAT_C),
    // Completion order is the reverse of spawn order; FLAT_C never completes.
    notice(5, FLAT_B, 'South wing done.'),
    step(6, 'MODEL', 'PLANNER_RESPONSE', { content: 'One wing is back.' }),
    notice(7, FLAT_A, 'North wing done.'),
    step(8, 'MODEL', 'PLANNER_RESPONSE', { content: 'Both wings are back.' }),
    step(9, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [spawn('Map the cellar.', 'climber'), spawn('Map the cellar.', 'climber')],
    }),
    spawned(10, FLAT_TWIN_HI),
    spawned(11, FLAT_TWIN_LO),
    step(12, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [spawn('Map the garage.', 'driver')] }),
    generic(
      13,
      'Created the following subagent:\n{\n' +
        `  "conversationId":  "${FLAT_TRUNC}",\n` +
        '  "logAbsoluteUri":  "file:///home/other/.gemini/antigrav',
    ),
  ]);
  writeTranscript(FLAT_TRUNC, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nMap the garage.\n</USER_REQUEST>' }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Garage: emugarage.' }),
  ]);
  writeTranscript(FLAT_A, [
    notice(0, FLAT_PARENT, 'Map the north wing.'),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'North wing: emunorth.' }),
  ]);
  writeTranscript(FLAT_B, [
    notice(0, FLAT_PARENT, 'Map the south wing.'),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [spawn('Measure the south stairs.', 'measure')] }),
    spawned(2, FLAT_GRAND),
    step(3, 'MODEL', 'PLANNER_RESPONSE', { content: 'South wing: emusouth.' }),
  ]);
  writeTranscript(FLAT_C, [
    notice(0, FLAT_PARENT, 'Map the attic.'),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Climbing: emuattic.' }),
  ]);
  for (const twin of [FLAT_TWIN_HI, FLAT_TWIN_LO]) {
    writeTranscript(twin, [
      notice(0, FLAT_PARENT, 'Map the cellar.'),
      step(1, 'MODEL', 'PLANNER_RESPONSE', { content: `Cellar mapped by ${twin}.` }),
    ]);
  }
  writeTranscript(FLAT_GRAND, [
    notice(0, FLAT_B, 'Measure the south stairs.'),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Stairs: ibisstairs.' }),
  ]);

  writeTranscript(USAGE, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', {
      content:
        '<USER_REQUEST>\nCount the tokens\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting ' +
        '`Model Selection` from None to Gemini Display (High). No need to comment on this change.\n</USER_SETTINGS_CHANGE>',
    }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', {
      content: 'Spawning a counter.',
      tool_calls: [spawn('Count the coins.', 'counter')],
      ...usage(1000, 5000, 200),
    }),
    spawned(2, USAGE_CHILD),
    step(3, 'MODEL', 'PLANNER_RESPONSE', { content: 'Checked.', ...usage('900', -5, 40) }),
    step(4, 'USER_EXPLICIT', 'USER_INPUT', {
      content:
        '<USER_REQUEST>\nAgain\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting ' +
        '`Model Selection` from Gemini Display (High) to Gemini Other (Low). No need to comment on this change.\n</USER_SETTINGS_CHANGE>',
    }),
    // An unpaired GENERIC: an assistant row that is not a response keeps the model id.
    step(5, 'MODEL', 'GENERIC', { content: 'stray usage note' }),
    // No text, thinking, or tool call: the row exists only for its usage.
    step(6, 'MODEL', 'PLANNER_RESPONSE', usage(300, 7000, 50)),
  ]);
  // Newer than every parent row, so it would win the context pick if sidechains counted.
  writeTranscript(USAGE_CHILD, [
    notice(0, USAGE, 'Count the coins.'),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Counting.', ...usage(400, 600, 70), created_at: at(50) }),
    step(2, 'MODEL', 'PLANNER_RESPONSE', { content: 'Counted.', ...usage(100, 900, 30), created_at: at(51) }),
    step(3, 'MODEL', 'PLANNER_RESPONSE', { ...usage(50, 150, 5), created_at: at(52) }),
  ]);

  writeTranscript(TIE, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nTie the clock\n</USER_REQUEST>' }),
    ...Array.from({ length: 8 }, (_, i) => step(i + 1, 'MODEL', 'PLANNER_RESPONSE', { content: `Note ${i + 1}.` })),
    // Rows 9 and 10 (a lexicographic uuid sort would put 9 last) share one second.
    step(9, 'MODEL', 'PLANNER_RESPONSE', { content: 'Earlier.', ...usage(100, 900, 10), created_at: at(30) }),
    step(10, 'MODEL', 'PLANNER_RESPONSE', { content: 'Later.', ...usage(200, 1800, 20), created_at: at(30) }),
  ]);

  writeTranscript(STEP_PARENT, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nCount the wildlife\n</USER_REQUEST>' }),
    // No spawn results follow (the session died before they were written).
    step(1, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [spawn('Count the bats.', 'counter'), spawn('Count the bats.', 'counter'), spawn('Count the owls.', 'counter')],
    }),
    // A completion-order zip would hand the owl counter the first (bat) prompt.
    notice(2, STEP_OWL, 'Owls counted.'),
    // Prompts that share their first line, so their descriptions are equal.
    step(3, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [spawn(AUDIT_PROMPT.web, 'web'), spawn(AUDIT_PROMPT.server, 'server')],
    }),
    step(4, 'MODEL', 'PLANNER_RESPONSE', {
      tool_calls: [spawn(REVIEW_PROMPT, 'lint'), spawn(REVIEW_PROMPT, 'logic')],
    }),
    // Only the first call's result was written before the session died.
    spawned(5, REVIEW_LINT),
  ]);
  for (const [child, prompt] of [
    [AUDIT_SERVER, AUDIT_PROMPT.server],
    [AUDIT_WEB, AUDIT_PROMPT.web],
    [REVIEW_LOGIC, REVIEW_PROMPT],
    [REVIEW_LINT, REVIEW_PROMPT],
  ] as const) {
    writeTranscript(child, [
      notice(0, STEP_PARENT, prompt),
      step(1, 'MODEL', 'PLANNER_RESPONSE', { content: `Done by ${child}.` }),
    ]);
  }
  writeTranscript(STEP_OWL, [
    notice(0, STEP_PARENT, 'Count the owls.'),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Owls: 4 tawnyowls.' }),
  ]);
  for (const twin of [STEP_TWIN_1, STEP_TWIN_2]) {
    writeTranscript(twin, [
      notice(0, STEP_PARENT, 'Count the bats.'),
      step(1, 'MODEL', 'PLANNER_RESPONSE', { content: `Bats counted by ${twin}.` }),
    ]);
  }

  // Grandchild: its own conversation, linked only from the CHILD's transcript.
  writeTranscript(GRANDCHILD, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', {
      content: '<USER_REQUEST>\nRead the manifest in /tmp/proj.\n</USER_REQUEST>',
    }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'The platypusmanifest lists 3 packages.' }),
  ]);

  // Orphan: a top-level conversation with NO history entry → unknown-cwd bucket.
  writeTranscript(ORPHAN, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: '<USER_REQUEST>\nHello there\n</USER_REQUEST>' }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'Hi!' }),
    // Orphan CODE_ACTION (no preceding write_to_file): must NOT become a canonical
    // Write with blank content (which would render an emptied-file diff).
    step(2, 'MODEL', 'CODE_ACTION', { content: 'Created file file:///tmp/orphan.md with requested content.' }),
  ]);

  // The uploaded image bytes referenced by the parent's USER_INPUT metadata,
  // plus the poisoned one: a symlink escaping the conversation dir.
  writeFileSync(IMG_ABS, Buffer.from(PNG_B64, 'base64'));
  writeFileSync(SECRET_ABS, 'secret bytes that must never be inlined');
  symlinkSync(SECRET_ABS, EVIL_ABS);

  writeTranscript(UPLOADS, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', {
      content:
        '<USER_REQUEST>\nCompare these screenshots\n</USER_REQUEST>\n' +
        '<ADDITIONAL_METADATA>\nThe user has uploaded 4 image(s):\n' +
        `- ${otherHome(UPLOADS, 'uploaded_media_a.png')}\n` +
        `- ${otherHome(UPLOADS, 'uploaded_media_missing.png')}\n` +
        `- ${otherHome(UPLOADS, 'uploaded_media_evil.png')}\n` +
        `- ${otherHome(UPLOADS, '../uploaded_media_dotdot.png')}\n</ADDITIONAL_METADATA>`,
      // The same upload as the first bullet, by its local absolute path.
      media: [{ mime_type: 'image/png', uri: join(UPLOADS_DIR, 'uploaded_media_a.png') }],
    }),
    step(1, 'MODEL', 'PLANNER_RESPONSE', { content: 'They differ.' }),
    step(2, 'USER_EXPLICIT', 'USER_INPUT', {
      content:
        '<USER_REQUEST>\nAnd these from Windows\n</USER_REQUEST>\n' +
        '<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n' +
        '- C:\\Users\\other\\Downloads\\uploaded_media_c.png\n</ADDITIONAL_METADATA>',
      media: [
        {
          mime_type: 'image/png',
          uri: `C:\\Users\\other\\.gemini\\antigravity-cli\\brain\\${UPLOADS}\\.user_uploaded\\uploaded_media_b.png`,
        },
      ],
    }),
  ]);
  mkdirSync(UPLOADS_DIR, { recursive: true });
  for (const name of ['uploaded_media_a.png', 'uploaded_media_b.png', 'uploaded_media_c.png']) {
    writeFileSync(join(UPLOADS_DIR, name), Buffer.from(PNG_B64, 'base64'));
  }
  // Inside the conversation dir, so only the `..` rejection keeps it from rendering.
  writeFileSync(join(cliDir, 'brain', UPLOADS, 'uploaded_media_dotdot.png'), Buffer.from(PNG_B64, 'base64'));
  symlinkSync(SECRET_ABS, join(UPLOADS_DIR, 'uploaded_media_evil.png'));

  writeTranscript(LINKED, [
    step(0, 'USER_EXPLICIT', 'USER_INPUT', {
      content:
        '<USER_REQUEST>\nLook at this\n</USER_REQUEST>\n' +
        `<ADDITIONAL_METADATA>\n- ${otherHome(LINKED, 'uploaded_media_l.png')}\n</ADDITIONAL_METADATA>`,
      media: [{ mime_type: 'image/png', uri: otherHome(LINKED, 'uploaded_media_l.png') }],
    }),
  ]);
  mkdirSync(OUTSIDE_UPLOADS, { recursive: true });
  writeFileSync(join(OUTSIDE_UPLOADS, 'uploaded_media_l.png'), 'linked dir bytes that must never be inlined');
  symlinkSync(OUTSIDE_UPLOADS, join(cliDir, 'brain', LINKED, '.user_uploaded'));

  // history.jsonl maps the PARENT (and only it) to a workspace. A leading
  // slash-command line without a conversationId is present (as in real data).
  writeFileSync(
    join(cliDir, 'history.jsonl'),
    jsonl([
      { display: '/statusline', timestamp: 1, workspace: '/tmp/proj' },
      { display: 'analyze', timestamp: 2, workspace: '/tmp/proj', conversationId: PARENT },
    ]),
  );

  // Global memory (Antigravity's global rules).
  mkdirSync(join(geminiHome, 'config', 'agents'), { recursive: true });
  mkdirSync(join(geminiHome, 'config', 'rules'), { recursive: true });
  writeFileSync(join(geminiHome, 'config', 'AGENTS.md'), '# Global rules\n- Be concise.\n');
  writeFileSync(join(geminiHome, 'GEMINI.md'), '# Gemini rules\n');
  symlinkSync(join(geminiHome, 'GEMINI.md'), join(geminiHome, 'config', 'GEMINI.md'));
  writeFileSync(join(geminiHome, 'config', 'rules', 'style.md'), '---\ntrigger: always_on\n---\n- Use tabs.\n');
  writeFileSync(join(geminiHome, 'config', 'rules', 'untriggered.md'), '# No frontmatter\n');
  writeFileSync(join(geminiHome, 'config', 'agents', 'AGENTS.md'), '# Not a rule file\n');
}

let app: FastifyInstance;
let closeConnection: () => Promise<void>;

beforeAll(async () => {
  writeFixtures();
  const Fastify = (await import('fastify')).default;
  const { registerRoutes } = await import('../src/routes/index.js');
  const { reindex } = await import('../src/data/index.js');
  ({ closeConnection } = await import('../src/db/duckdb.js'));

  app = Fastify();
  await registerRoutes(app);
  await reindex();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await closeConnection?.();
  rmSync(work, { recursive: true, force: true });
});

const get = (url: string) => app.inject({ method: 'GET', url });
type Session = {
  id: string;
  connectorId: string;
  title: string;
  models: string[];
  projectDisplayName: string;
  totalTokens: number;
  totalCostUsd: number;
  hasSidechain: boolean;
};
const sessions = async (): Promise<Session[]> => (await get('/api/sessions')).json();
const sessionById = async (id: string): Promise<Session> =>
  (await sessions()).find((s) => s.id === id) as Session;

describe('antigravity session indexing', () => {
  it('re-parents the subagent (no orphan session) and tags sessions antigravity', async () => {
    const list = await sessions();
    // The subagent conversation is merged into the parent — NOT its own session.
    // PROMPTED's step-0 sender has no transcript here, so it stays top-level.
    expect(list.map((s) => s.id).sort()).toEqual(
      [PARENT, ORPHAN, UPLOADS, LINKED, COMPACT, CLI, CLI_ONLY, EDITS, USAGE, TIE, PROMPTED, FLAT_PARENT, STEP_PARENT].sort(),
    );
    for (const s of list) expect(s.connectorId).toBe('antigravity');
  });

  it('resolves cwd from history.jsonl, with the unknown bucket as fallback', async () => {
    expect((await sessionById(PARENT)).projectDisplayName).toBe('proj');
    // No history entry for the orphan conversation → the Antigravity unknown bucket.
    expect((await sessionById(ORPHAN)).projectDisplayName).toBe('(unknown — Antigravity)');
  });

  it('derives the title from the unwrapped first user message and parses the model', async () => {
    const p = await sessionById(PARENT);
    expect(p.title).toBe('Analyze my projects');
    expect(p.models).toContain('Gemini 3.5 Flash (Medium)');
  });

  it('indexes a transcript without token fields at zero usage, with no context', async () => {
    const p = await sessionById(PARENT);
    expect(p.totalTokens).toBe(0);
    expect(p.totalCostUsd).toBe(0);
    expect(p.hasSidechain).toBe(true); // the re-parented subagent rows
    expect((await get(`/api/sessions/${PARENT}`)).json().meta.contextTokens).toBeUndefined();
  });

  it('exposes the antigravity source and groups analytics by the agent', async () => {
    const sources = (await get('/api/sources')).json();
    expect(sources.some((s: { id: string }) => s.id === 'antigravity')).toBe(true);
    const { rows } = (await get('/api/analytics?groupBy=agent')).json();
    expect(rows.map((r: { key: string }) => r.key)).toContain('antigravity');
  });

  it('indexes subagent content under the parent session (searchable)', async () => {
    // "Found 3 projects." lives only in the subagent transcript; it must surface
    // under the PARENT session, proving the re-parented rows are indexed.
    const { sessions: results } = (await get('/api/search?q=Found 3 projects')).json();
    expect(results.some((r: { sessionId: string }) => r.sessionId === PARENT)).toBe(true);
    expect(results.some((r: { sessionId: string }) => r.sessionId === CHILD)).toBe(false);
  });

  it('surfaces the global rules Antigravity loads, and only those', async () => {
    const { global } = (await get('/api/memory')).json();
    const ag = global.find((g: { connectorId: string }) => g.connectorId === 'antigravity');
    expect(ag).toBeTruthy();
    expect(ag.label).toBe('Antigravity');
    expect(ag.sources.map((s: { title: string }) => s.title)).toEqual([
      'GEMINI.md (global)',
      'config/AGENTS.md (global)',
      'rules/style.md (global)',
    ]);
  });
});

describe('antigravity session detail', () => {
  it('nests the subagent under its invoke_subagent (Task) call', async () => {
    const detail = (await get(`/api/sessions/${PARENT}`)).json();
    expect(detail.subagents).toHaveLength(2);
    const run = detail.subagents.find((r: { agentId: string }) => r.agentId === CHILD);
    expect(run.agentType).toBe('research');
    expect(run.description).toBe('Inspect all subdirectories inside /tmp/proj.');
    expect(run.thread.length).toBeGreaterThan(0);

    // Empty-string coalescing: the subagent's view_file had AbsolutePath:'' with
    // the real path in Path → the Read must use the real path, not ''.
    const subFlat = run.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);
    const subRead = subFlat.find((b: Record<string, unknown>) => b.kind === 'tool' && b.name === 'Read');
    expect(subRead.input).toEqual({ file_path: '/tmp/proj/a/README.md' });

    // The run is anchored to the main-thread Task tool call spawned from invoke_subagent.
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);
    const task = flat.find((b: Record<string, unknown>) => b.kind === 'tool' && b.name === 'Task');
    expect(task).toBeTruthy();
    expect(run.toolUseId).toBe(task.id);
    expect(run.parentAgentId).toBeUndefined(); // spawned by the root conversation
  });

  it('nests a subagent of the subagent under the call in its parent run', async () => {
    const detail = (await get(`/api/sessions/${PARENT}`)).json();
    const child = detail.subagents.find((r: { agentId: string }) => r.agentId === CHILD);
    // The spawning `invoke_subagent` → Task lives in the CHILD's thread, and its
    // description exists nowhere else — only the parent pointer scopes the match
    // there instead of the root's (differently described) Task call.
    const innerTask = child.thread
      .flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks)
      .find((b: Record<string, unknown>) => b.kind === 'tool' && b.name === 'Task');
    expect(innerTask.input).toMatchObject({
      description: 'Read the manifest in /tmp/proj.',
      subagent_type: 'read',
    });

    const grandchild = detail.subagents.find((r: { agentId: string }) => r.agentId === GRANDCHILD);
    expect(grandchild).toMatchObject({
      agentType: 'read',
      description: 'Read the manifest in /tmp/proj.',
      toolUseId: innerTask.id,
      parentAgentId: CHILD,
    });
    expect(JSON.stringify(grandchild.thread)).toContain('platypusmanifest');
    expect(JSON.stringify(detail.thread)).not.toContain('platypusmanifest');
  });

  it('renders plaintext thinking, a canonical Write, a synthesized Read, and the image', async () => {
    const detail = (await get(`/api/sessions/${PARENT}`)).json();
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);

    // Plaintext thinking renders in full (unlike Codex/Copilot's empty blocks).
    const thinking = flat.find((b: Record<string, unknown>) => b.type === 'thinking');
    expect(thinking.thinking).toBe('Let me look around the workspace.');

    // write_to_file → canonical Write (what changeset.ts keys off for Files-changed).
    const write = flat.find((b: Record<string, unknown>) => b.kind === 'tool' && b.name === 'Write');
    expect(write.input).toEqual({ file_path: '/tmp/proj/summary.md', content: '# Summary\nAll good.' });

    // list_dir result folded into its call.
    const list = flat.find((b: Record<string, unknown>) => b.kind === 'tool' && b.name === 'list_dir');
    expect(JSON.stringify(list.result.content)).toContain('README.md');

    // The VIEW_FILE with no preceding call → synthesized Read, result attached.
    const read = flat.find((b: Record<string, unknown>) => b.kind === 'tool' && b.name === 'Read');
    expect(JSON.stringify(read.result.content)).toContain('README.md');

    // Uploaded screenshot → base64 ImageBlock (carried as an attachment block).
    // Only the legit upload is inlined — the symlinked one escaping the
    // conversation dir is refused, so exactly one image comes back.
    const atts = flat.filter((b: Record<string, unknown>) => b.kind === 'attachment');
    expect(atts).toHaveLength(1);
    expect(atts[0].attachment).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG_B64 },
    });
    expect(JSON.stringify(detail)).not.toContain(
      Buffer.from('secret bytes that must never be inlined').toString('base64'),
    );
  });

  it('does not synthesize a blank Write for an orphan write result', async () => {
    const detail = (await get(`/api/sessions/${ORPHAN}`)).json();
    const flat = detail.thread.flatMap((t: { blocks: Record<string, unknown>[] }) => t.blocks);
    // The orphan CODE_ACTION must not become a canonical Write (no phantom empty diff).
    expect(flat.some((b: Record<string, unknown>) => b.kind === 'tool' && b.name === 'Write')).toBe(false);
    // Its content is still surfaced as text.
    expect(JSON.stringify(detail.thread)).toContain('Created file');
  });

  it('renders the SYSTEM_MESSAGE subagent summary and drops truncation scaffolding', async () => {
    const detail = (await get(`/api/sessions/${PARENT}`)).json();
    const serialized = JSON.stringify(detail.thread);
    expect(serialized).toContain('Projects found: 3.'); // the subagent's returned summary
    expect(serialized).not.toContain('CHECKPOINT 0'); // truncation scaffolding dropped
  });
});

describe('antigravity compactions', () => {
  it('turns a "Resuming from a compaction" CHECKPOINT into one boundary with its size', async () => {
    const detail = (await get(`/api/sessions/${COMPACT}`)).json();
    expect(detail.meta.compactionCount).toBe(1); // the empty CHECKPOINT is not one
    const stamped = detail.thread.filter((t: { compaction?: unknown }) => t.compaction);
    expect(stamped).toHaveLength(1);
    // preTokens comes from the CHECKPOINT (not the 95,000 the turn before it
    // would give); postTokens is derived from the first response after it.
    expect(stamped[0].compaction).toMatchObject({ summary: 'SUMMARY TEXT', preTokens: 6000, postTokens: 6500 });
    expect(detail.thread.map((t: { role: string }) => t.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('counts none for legacy truncation scaffolding or a subagent compaction', async () => {
    const detail = (await get(`/api/sessions/${PARENT}`)).json();
    expect(detail.meta.compactionCount).toBe(0); // a signal-bearing agent reports a real 0
    expect(JSON.stringify(detail.thread)).not.toContain('SUB SUMMARY');
    const child = detail.subagents.find((r: { agentId: string }) => r.agentId === CHILD);
    const stamped = child.thread.filter((t: { compaction?: unknown }) => t.compaction);
    expect(stamped).toHaveLength(1);
    expect(stamped[0].compaction).toMatchObject({ summary: 'SUB SUMMARY', preTokens: 10 });
  });

  it("never counts a compaction's own tokens as usage or context", async () => {
    const detail = (await get(`/api/sessions/${COMPACT}`)).json();
    expect(detail.meta.totalTokens).toBe(80000 + 15000 + 500 + 2500 + 4000 + 100);
    expect(detail.meta.contextTokens).toBe(2500 + 4000);
  });
});

describe('antigravity per-response usage', () => {
  // Main thread: 1000/5000/200, the malformed response (0/0/40), and the
  // block-less one 300/7000/50. The subagent: 400/600/70, 100/900/30, and the
  // block-less 50/150/5.
  const IN = 1000 + 300 + 400 + 100 + 50;
  const CACHE_READ = 5000 + 7000 + 600 + 900 + 150;
  const OUT = 200 + 40 + 50 + 70 + 30 + 5;
  const query = async (sql: string): Promise<Record<string, unknown>[]> => {
    const { getConnection, queryRows } = await import('../src/db/duckdb.js');
    return queryRows(await getConnection(), sql);
  };

  it('sums every response, a malformed and a block-less one included', async () => {
    const [row] = await query(
      `SELECT sum(input_tokens) AS i, sum(cache_read_tokens) AS cr, sum(output_tokens) AS o,
              sum(cache_write_tokens) AS cw
       FROM events WHERE session_id = '${USAGE}' AND usage_canonical`,
    );
    expect([row!.i, row!.cr, row!.o, row!.cw].map(Number)).toEqual([IN, CACHE_READ, OUT, 0]);
    expect((await sessionById(USAGE)).totalTokens).toBe(IN + CACHE_READ + OUT);
  });

  it('prices the tokens exactly at the gemini family rates', async () => {
    const pricing = JSON.parse(readFileSync(new URL('../pricing.json', import.meta.url), 'utf8'));
    const rate = pricing.families.gemini as { input: number; output: number; cacheRead: number };
    const expected = (IN * rate.input + OUT * rate.output + CACHE_READ * rate.cacheRead) / 1e6;
    expect((await sessionById(USAGE)).totalCostUsd).toBeCloseTo(expected, 12);
  });

  it("reads context from the last main-thread response, never a subagent's", async () => {
    const meta = (await get(`/api/sessions/${USAGE}`)).json().meta;
    expect(meta.contextTokens).toBe(300 + 7000);
    // No window is configured for an unknown gemini id, so no percentage either.
    expect(meta.contextWindow).toBeUndefined();
  });

  it('totals a subagent run from its own rows', async () => {
    const detail = (await get(`/api/sessions/${USAGE}`)).json();
    const run = detail.subagents.find((r: { agentId: string }) => r.agentId === USAGE_CHILD);
    expect(run.totalTokens).toBe(400 + 600 + 70 + 100 + 900 + 30 + 50 + 150 + 5);
  });

  it('breaks a same-second tie between two responses by append order', async () => {
    expect((await get(`/api/sessions/${TIE}`)).json().meta.contextTokens).toBe(200 + 1800);
  });

  it("reports the responses' model id as the session's only model", async () => {
    expect((await sessionById(USAGE)).models).toEqual(['gemini-x-test']);
  });
});

describe('antigravity uploaded images', () => {
  type Item = { role: string; blocks: Record<string, unknown>[] };
  const userTurn = (thread: Item[], text: string): Item =>
    thread.find((t) => t.role === 'user' && t.blocks.some((b) => b.kind === 'text' && b.text === text)) as Item;
  const images = (t: Item): Record<string, unknown>[] => t.blocks.filter((b) => b.kind === 'attachment');
  const pngBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } };

  it('inlines a .user_uploaded/ file once, from another machine\'s or a Windows path', async () => {
    const { thread } = (await get(`/api/sessions/${UPLOADS}`)).json();
    // Bullet (another $HOME) + media (local path) name the same file → one block.
    // The missing upload, the symlink escaping the dir, and the `..` path add none.
    const first = images(userTurn(thread, 'Compare these screenshots'));
    expect(first).toHaveLength(1);
    expect(first[0]!.attachment).toEqual(pngBlock);
    // A Windows media uri under brain/<conv>/ and a Windows bullet outside it.
    const second = images(userTurn(thread, 'And these from Windows'));
    expect(second).toHaveLength(2);
    for (const b of second) expect(b.attachment).toEqual(pngBlock);
    expect(JSON.stringify(thread)).not.toContain(
      Buffer.from('secret bytes that must never be inlined').toString('base64'),
    );
  });

  it('refuses a .user_uploaded/ dir symlinked outside the conversation dir', async () => {
    const { thread } = (await get(`/api/sessions/${LINKED}`)).json();
    expect(images(userTurn(thread, 'Look at this'))).toHaveLength(0);
    expect(JSON.stringify(thread)).not.toContain(
      Buffer.from('linked dir bytes that must never be inlined').toString('base64'),
    );
  });

  it('lists every candidate under the conversation dir, deduped, and none for a `..` path', async () => {
    const { uploadedImagePaths } = await import('../src/connectors/antigravity/normalize.js');
    const convDir = join(cliDir, 'brain', UPLOADS);
    const transcript = join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl');
    expect(uploadedImagePaths(transcript).sort()).toEqual(
      [
        join(UPLOADS_DIR, 'uploaded_media_a.png'),
        join(UPLOADS_DIR, 'uploaded_media_missing.png'),
        join(UPLOADS_DIR, 'uploaded_media_evil.png'),
        join(UPLOADS_DIR, 'uploaded_media_b.png'),
        join(UPLOADS_DIR, 'uploaded_media_c.png'),
        join(convDir, 'uploaded_media_c.png'),
      ].sort(),
    );
  });
});

describe('antigravity CLI tool results and system notices', () => {
  type Block = Record<string, unknown> & { result?: { content: unknown; isError?: boolean } };
  type Item = { role: string; blocks: Block[] };
  const thread = async (id: string): Promise<Item[]> => (await get(`/api/sessions/${id}`)).json().thread;
  const tools = (items: Item[]): Block[] => items.flatMap((t) => t.blocks).filter((b) => b.kind === 'tool');
  const tool = (items: Item[], name: string, input: Record<string, unknown>): Block =>
    tools(items).find((b) => b.name === name && JSON.stringify(b.input).includes(JSON.stringify(input).slice(1, -1))) as Block;
  const resultOf = (b: Block): string => JSON.stringify(b.result?.content ?? null);

  it('pairs GENERIC results with their calls by position within one response', async () => {
    const items = await thread(CLI);
    expect(resultOf(tool(items, 'Read', { file_path: '/tmp/cli/a.txt' }))).toContain('alpha contents');
    expect(resultOf(tool(items, 'Bash', { command: 'ls' }))).toContain('ls output');
    // Three calls, two results: the third stays open, and the next response's
    // results pair with that response's calls (nothing shifts).
    expect(tool(items, 'send_message', { Message: 'hi' }).result).toBeUndefined();
    expect(resultOf(tool(items, 'Bash', { command: 'pwd' }))).toContain('pwd output');
    // A typed record answers the typed call in the same response.
    expect(resultOf(tool(items, 'Read', { file_path: '/tmp/cli/b.txt' }))).toContain('beta contents');
    // The step-less record's call is answered too; a failed call keeps its content.
    expect(resultOf(tool(items, 'Bash', { command: 'whoami' }))).toContain('whoami output');
  });

  it('pairs every call positionally in a transcript with no typed records', async () => {
    const items = await thread(CLI_ONLY);
    expect(resultOf(tool(items, 'list_dir', { DirectoryPath: '/tmp/only' }))).toContain('dir listing');
    expect(resultOf(tool(items, 'Read', { file_path: '/tmp/only/x.txt' }))).toContain('x contents');
    // An empty-content failure renders its error text as the result.
    expect(resultOf(tool(items, 'Bash', { command: 'false' }))).toContain('exit status 1: kiwifail');
  });

  it('flags a GENERIC result with status ERROR or an error field as a failed call', async () => {
    const cli = await thread(CLI);
    expect(tool(cli, 'Bash', { command: 'whoami' }).result?.isError).toBe(true);
    // A backgrounded call and a typed record are not failures.
    expect(tool(cli, 'Bash', { command: 'ls' }).result?.isError).toBe(false);
    expect(tool(cli, 'Read', { file_path: '/tmp/cli/b.txt' }).result?.isError).toBe(false);
    const only = await thread(CLI_ONLY);
    expect(tool(only, 'Bash', { command: 'false' }).result?.isError).toBe(true);
    expect(tool(only, 'Read', { file_path: '/tmp/only/x.txt' }).result?.isError).toBe(false);
  });

  it('does not pair a GENERIC across a USER_INPUT', async () => {
    const items = await thread(CLI_ONLY);
    expect(tool(items, 'Bash', { command: 'sleep 9' }).result).toBeUndefined();
    const late = items.find((t) => t.blocks.some((b) => b.kind === 'text' && String(b.text).includes('late sleep output')));
    expect(late?.role).toBe('assistant');
  });

  it('renders a GENERIC with no open call as assistant text', async () => {
    const items = await thread(CLI);
    const stray = items.find((t) => t.blocks.some((b) => b.kind === 'text' && String(b.text).includes('stray generic output')));
    expect(stray?.role).toBe('assistant');
    expect(tools(items).some((b) => resultOf(b).includes('stray generic output'))).toBe(false);
  });

  it('derives unique tool ids per file, including a record with no step_index', async () => {
    const items = await thread(CLI);
    const ids = tools(items).map((b) => String(b.id));
    expect(ids).toHaveLength(8);
    expect(new Set(ids).size).toBe(ids.length);
    expect(tool(items, 'Bash', { command: 'whoami' }).id).toBe(`${CLI}-p8-c0`);
    // The two records sharing step 14 are told apart by file position.
    expect(tool(items, 'Bash', { command: 'date' }).id).toBe(`${CLI}-s14.14-c0`);
    expect(tool(items, 'Bash', { command: 'uptime' }).id).toBe(`${CLI}-s14.15-c0`);
  });

  it('collapses system notices as task notifications, kept searchable and out of the title', async () => {
    const items = await thread(CLI);
    const noticeText = (needle: string): string =>
      String(
        items
          .filter((t) => t.role === 'user')
          .flatMap((t) => t.blocks)
          .find((b) => b.kind === 'text' && String(b.text).includes(needle))?.text,
      );
    for (const needle of ['zebrafinish', 'wombatcancel', 'quokkaresult']) {
      expect(noticeText(needle)).toMatch(/^<task-notification>\n[\s\S]*\n<\/task-notification>$/);
    }
    // The first record is a notice, so the fallback title skips to the real prompt.
    expect((await sessionById(CLI)).title).toBe('Run the CLI tools');
    for (const q of ['zebrafinish', 'quokkaresult']) {
      const { sessions: results } = (await get(`/api/search?q=${q}`)).json();
      expect(results.some((r: { sessionId: string }) => r.sessionId === CLI)).toBe(true);
    }
  });

  it("keeps a first-record prompt from a conversation as plain user text", async () => {
    const items = await thread(PROMPTED);
    expect(items[0]!.role).toBe('user');
    expect(items[0]!.blocks).toContainEqual(expect.objectContaining({ kind: 'text', text: 'Survey the ferns in /tmp/ferns.' }));
    expect((await sessionById(PROMPTED)).title).toBe('Survey the ferns in /tmp/ferns.');
  });
});

describe('antigravity CLI file tools', () => {
  type Block = Record<string, unknown> & { result?: { content: unknown } };
  const blocks = async (): Promise<Block[]> =>
    (await get(`/api/sessions/${EDITS}`))
      .json()
      .thread.flatMap((t: { blocks: Block[] }) => t.blocks)
      .filter((b: Block) => b.kind === 'tool');
  const byPath = (all: Block[], path: string): Block =>
    all.find((b) => JSON.stringify(b.input).includes(path)) as Block;
  const query = async (sql: string): Promise<Record<string, unknown>[]> => {
    const { getConnection, queryRows } = await import('../src/db/duckdb.js');
    return queryRows(await getConnection(), sql);
  };

  it('maps confirmed write_file and single/batch edit_file to Write/Edit/MultiEdit', async () => {
    const all = await blocks();
    expect(byPath(all, '/tmp/edits/new.ts')).toMatchObject({
      name: 'Write',
      input: { file_path: '/tmp/edits/new.ts', content: 'a\nb\nc' },
    });
    expect(byPath(all, '/tmp/edits/one.ts')).toMatchObject({
      name: 'Edit',
      input: { file_path: '/tmp/edits/one.ts', old_string: 'old line', new_string: 'new line\nextra line' },
    });
    expect(byPath(all, '/tmp/edits/many.ts')).toMatchObject({
      name: 'MultiEdit',
      input: {
        file_path: '/tmp/edits/many.ts',
        edits: [
          { old_string: 'x1', new_string: 'y1' },
          { old_string: 'x2\nx3', new_string: 'y2' },
        ],
      },
    });
  });

  it('lists only the confirmed edits in Files changed, with their line counts', async () => {
    const rows = await query(
      `SELECT file_path, tool_name, additions, deletions FROM file_edits
       WHERE session_id = '${EDITS}' ORDER BY file_path`,
    );
    expect(rows.map((r) => [r.file_path, r.tool_name, Number(r.additions), Number(r.deletions)])).toEqual([
      ['/tmp/edits/many.ts', 'MultiEdit', 2, 3],
      ['/tmp/edits/new.ts', 'Write', 3, 0],
      ['/tmp/edits/one.ts', 'Edit', 2, 1],
    ]);
  });

  it('keeps a failed, backgrounded, or unanswered edit_file under its raw name', async () => {
    const all = await blocks();
    for (const path of ['/tmp/edits/failed.ts', '/tmp/edits/running.ts', '/tmp/edits/unanswered.ts']) {
      expect(byPath(all, path)).toMatchObject({ name: 'edit_file', input: { Path: path } });
    }
    expect(JSON.stringify(byPath(all, '/tmp/edits/failed.ts').result?.content)).toContain('target not found: f');
    expect(byPath(all, '/tmp/edits/unanswered.ts').result).toBeUndefined();
  });

  it('keeps every edit raw in a response that got fewer results than calls', async () => {
    const all = await blocks();
    for (const path of ['/tmp/edits/partial-a.ts', '/tmp/edits/partial-b.ts']) {
      expect(byPath(all, path)).toMatchObject({ name: 'edit_file', input: { Path: path } });
    }
    // The result still renders on the call it pairs with positionally.
    expect(JSON.stringify(byPath(all, '/tmp/edits/partial-a.ts').result?.content)).toContain('Edited one of them');
  });

  it('skips non-object lines and tolerates a non-object tool call', async () => {
    expect((await sessions()).some((s) => s.id === EDITS)).toBe(true);
    const thread = (await get(`/api/sessions/${EDITS}`)).json().thread;
    expect(JSON.stringify(thread)).toContain('Null call.');
    expect(JSON.stringify(thread)).toContain('Edits finished.');
  });

  it('renders read_file as Read with its result, and a SKILL.md read counts the skill', async () => {
    const read = byPath(await blocks(), 'SKILL.md');
    expect(read).toMatchObject({
      name: 'Read',
      input: { file_path: '/home/x/.gemini/skills/foo/SKILL.md', offset: 3, limit: 10 },
    });
    expect(JSON.stringify(read.result?.content)).toContain('foo skill body');
    const rows = await query(`SELECT skill_names FROM events WHERE session_id = '${EDITS}' AND skill_names <> ''`);
    expect(rows.map((r) => r.skill_names)).toEqual(['foo']);
  });
});

describe('antigravity CLI subagent linkage', () => {
  type Block = Record<string, unknown> & { result?: { content: unknown } };
  type Item = { blocks: Block[] };
  type Run = { agentId: string; agentType: string; toolUseId?: string; parentAgentId?: string; thread: Item[] };
  const detail = async (id: string): Promise<{ thread: Item[]; subagents: Run[] }> =>
    (await get(`/api/sessions/${id}`)).json();
  const tasks = (items: Item[]): Block[] => items.flatMap((t) => t.blocks).filter((b) => b.kind === 'tool' && b.name === 'Task');
  const runOf = (runs: Run[], id: string): Run => runs.find((r) => r.agentId === id) as Run;

  it('nests parallel flat-args spawns under their own Task, whatever the completion order', async () => {
    const { thread, subagents } = await detail(FLAT_PARENT);
    const spawns = tasks(thread).slice(0, 3);
    expect(spawns.map((b) => b.id)).toEqual([`${FLAT_PARENT}-s1-c0`, `${FLAT_PARENT}-s1-c1`, `${FLAT_PARENT}-s1-c2`]);
    // The Task carries its spawn result.
    expect(JSON.stringify(spawns[0]!.result?.content)).toContain(FLAT_A);
    expect(runOf(subagents, FLAT_A)).toMatchObject({ agentType: 'research', toolUseId: spawns[0]!.id });
    expect(runOf(subagents, FLAT_B)).toMatchObject({ agentType: 'explorer', toolUseId: spawns[1]!.id });
    for (const id of [FLAT_A, FLAT_B]) expect(runOf(subagents, id).parentAgentId).toBeUndefined();
  });

  it('pairs identical spawns by their spawn results, not by file order', async () => {
    const { subagents } = await detail(FLAT_PARENT);
    expect(runOf(subagents, FLAT_TWIN_HI).toolUseId).toBe(`${FLAT_PARENT}-s9-c0`);
    expect(runOf(subagents, FLAT_TWIN_LO).toolUseId).toBe(`${FLAT_PARENT}-s9-c1`);
  });

  it('attaches a run that has not completed yet', async () => {
    const { thread, subagents } = await detail(FLAT_PARENT);
    expect(runOf(subagents, FLAT_C)).toMatchObject({ agentType: 'climber', toolUseId: tasks(thread)[2]!.id });
    expect(JSON.stringify(runOf(subagents, FLAT_C).thread)).toContain('emuattic');
  });

  it('reads the child id from a spawn result whose JSON is cut off', async () => {
    const { subagents } = await detail(FLAT_PARENT);
    expect(runOf(subagents, FLAT_TRUNC)).toMatchObject({ agentType: 'driver', toolUseId: `${FLAT_PARENT}-s12-c0` });
  });

  it('nests a flat-args grandchild under the call in its parent run', async () => {
    const { thread, subagents } = await detail(FLAT_PARENT);
    const grand = runOf(subagents, FLAT_GRAND);
    expect(grand).toMatchObject({ agentType: 'measure', parentAgentId: FLAT_B, toolUseId: `${FLAT_B}-s1-c0` });
    expect(tasks(runOf(subagents, FLAT_B).thread).map((b) => b.id)).toEqual([`${FLAT_B}-s1-c0`]);
    expect(JSON.stringify(grand.thread)).toContain('ibisstairs');
    expect(JSON.stringify(thread)).not.toContain('ibisstairs');
  });

  it('links a child by its step-0 sender when the spawn result is missing', async () => {
    const { thread, subagents } = await detail(STEP_PARENT);
    expect(subagents.map((r) => r.agentId).sort()).toEqual(
      [STEP_OWL, STEP_TWIN_1, STEP_TWIN_2, AUDIT_SERVER, AUDIT_WEB, REVIEW_LOGIC, REVIEW_LINT].sort(),
    );
    const owlTask = tasks(thread).find((b) => (b.input as { prompt: string }).prompt === 'Count the owls.')!;
    expect(runOf(subagents, STEP_OWL)).toMatchObject({ agentType: 'counter', toolUseId: owlTask.id });
    expect(runOf(subagents, STEP_OWL).parentAgentId).toBeUndefined();
    // Identical prompts each take their own call, first unclaimed in spawn order.
    const batTasks = tasks(thread).filter((b) => (b.input as { prompt: string }).prompt === 'Count the bats.');
    expect([STEP_TWIN_1, STEP_TWIN_2].map((id) => runOf(subagents, id).toolUseId).sort()).toEqual(
      batTasks.map((b) => b.id).sort(),
    );
  });

  it('pairs step-0 children by their full prompt, not a shared first line', async () => {
    const { subagents } = await detail(STEP_PARENT);
    expect(runOf(subagents, AUDIT_WEB)).toMatchObject({ agentType: 'web', toolUseId: `${STEP_PARENT}-s3-c0` });
    expect(runOf(subagents, AUDIT_SERVER)).toMatchObject({ agentType: 'server', toolUseId: `${STEP_PARENT}-s3-c1` });
    // In a response cut short, a call its spawn result already claimed is skipped.
    expect(runOf(subagents, REVIEW_LINT)).toMatchObject({ agentType: 'lint', toolUseId: `${STEP_PARENT}-s4-c0` });
    expect(runOf(subagents, REVIEW_LOGIC)).toMatchObject({ agentType: 'logic', toolUseId: `${STEP_PARENT}-s4-c1` });
  });

  it('changes a child\'s and its children\'s discovery keys when its parent arrives with an older mtime', async () => {
    const { antigravityConnector } = await import('../src/connectors/antigravity/antigravity.js');
    const root = { name: 'cli', path: join(work, 'late-parent') };
    const transcript = (conv: string): string =>
      join(root.path, 'brain', conv, '.system_generated', 'logs', 'transcript_full.jsonl');
    const writeAt = (conv: string, records: unknown[], when: string | number): void => {
      mkdirSync(join(transcript(conv), '..'), { recursive: true });
      writeFileSync(transcript(conv), jsonl(records));
      const t = typeof when === 'number' ? when : new Date(when);
      utimesSync(transcript(conv), t, t);
    };
    const keyOf = (conv: string): number | undefined =>
      antigravityConnector.discover(root).find((f) => f.path === transcript(conv))?.mtimeMs;
    const parent = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const child = 'eeeeeeee-0000-0000-0000-00000000000a';
    /** Spawned by the child: their root moves from the child to the parent. */
    const grandOlder = 'eeeeeeee-0000-0000-0000-0000000000b1';
    const grandNewer = 'eeeeeeee-0000-0000-0000-0000000000b2';

    const promptFrom = (sender: string, body: string) =>
      step(0, 'SYSTEM', 'SYSTEM_MESSAGE', {
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}</SYSTEM_MESSAGE>`,
      });
    // Seconds with binary-exact fractions, so the floored mtimes are exact: the
    // child is 1 ms newer than grandOlder, and grandNewer is newer than both.
    const base = Date.parse('2026-06-01T00:00:00Z') / 1000;
    writeAt(child, [promptFrom(parent, 'Sweep the porch.')], base + 0.501953125);
    writeAt(grandOlder, [promptFrom(child, 'Sweep the steps.')], base + 0.5);
    writeAt(grandNewer, [promptFrom(child, 'Sweep the path.')], base + 1);
    const convs = [child, grandOlder, grandNewer];
    const unlinked = convs.map(keyOf);
    // A mirror keeps the source mtime: the parent lands later but is older.
    writeAt(parent, [step(0, 'USER_EXPLICIT', 'USER_INPUT', { content: 'porch' })], '2026-01-01T00:00:00Z');
    const linked = convs.map(keyOf);
    convs.forEach((_, i) => expect(linked[i]).not.toBe(unlinked[i]));
    rmSync(join(root.path, 'brain', parent), { recursive: true });
    expect(convs.map(keyOf)).toEqual(unlinked);
  });
});
