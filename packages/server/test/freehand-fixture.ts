/**
 * Synthetic FreeHand session dirs for tests: `session.json`, `log/journal.jsonl`
 * and, per bash call, its `log/outputs/` file, laid out as FreeHand writes them.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Epoch seconds of `2026-08-01T09:00:00Z`, the base every fixture times from. */
export const FREEHAND_T0 = Date.parse('2026-08-01T09:00:00.000Z') / 1000;

export interface FreehandFixture {
  /** Extra `session.json` fields (`title`, `interactive`, …). */
  info?: Record<string, unknown>;
  /** `task.md` — the first message of a headless run. */
  task?: string;
  /** Output files under `log/outputs/`, by file name. */
  outputs?: Record<string, string>;
  /** Files under `images/`, by file name. */
  images?: Record<string, Buffer>;
  /** `session.json.created`; defaults to the base time. */
  created?: string;
}

/** Write one session dir under `sessionsDir`; returns its journal path. */
export function writeFreehandSession(
  sessionsDir: string,
  id: string,
  journal: Record<string, unknown>[],
  fx: FreehandFixture = {},
): string {
  const dir = join(sessionsDir, id);
  mkdirSync(join(dir, 'log', 'outputs'), { recursive: true });
  writeFileSync(
    join(dir, 'session.json'),
    JSON.stringify({
      id,
      cwd: '/tmp/freehandproj',
      project: '/tmp/freehandproj',
      created: fx.created ?? '2026-08-01T09:00:00+0000',
      interactive: true,
      ...fx.info,
    }),
  );
  if (fx.task !== undefined) writeFileSync(join(dir, 'task.md'), fx.task);
  for (const [name, text] of Object.entries(fx.outputs ?? {})) {
    writeFileSync(join(dir, 'log', 'outputs', name), text);
  }
  if (fx.images) {
    mkdirSync(join(dir, 'images'), { recursive: true });
    for (const [name, data] of Object.entries(fx.images)) writeFileSync(join(dir, 'images', name), data);
  }
  const path = join(dir, 'log', 'journal.jsonl');
  writeFileSync(path, journal.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return path;
}

/**
 * A request number unique to session `id`. The billed-call id is
 * `freehand:<ts>:<request>`, so two fixture sessions written at the same
 * times would otherwise share one and split a single bill between them.
 */
export function requestOf(id: string, n = 1): number {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 1_000_000;
  return h * 100 + n;
}

/** A `model_call` record at `s` seconds past the base time. */
export function modelCall(s: number, request: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: FREEHAND_T0 + s,
    turn: request,
    kind: 'model_call',
    request,
    model: 'gpt-5.4',
    request_model: 'gpt-5.4',
    status: 'completed',
    input_tokens: 1000,
    cached_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 50,
    reasoning_tokens: 0,
    ...extra,
  };
}

/** A bash `tool_call` + `tool_result` pair whose output lives in `<sessionsDir>/<id>/log/outputs/<file>`. */
export function bashCall(
  s: number,
  turn: number,
  command: string,
  output: { sessionsDir: string; id: string; file: string; exitCode?: number },
): Record<string, unknown>[] {
  return [
    { ts: FREEHAND_T0 + s, turn, kind: 'tool_call', tool: 'bash', args: JSON.stringify({ command, timeout_s: 10 }) },
    {
      ts: FREEHAND_T0 + s + 0.5,
      turn,
      kind: 'tool_result',
      tool: 'bash',
      exit_code: output.exitCode ?? 0,
      killed: false,
      duration_s: 0.5,
      chars: 10,
      output: join(output.sessionsDir, output.id, 'log', 'outputs', output.file),
    },
  ];
}
