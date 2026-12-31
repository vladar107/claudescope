import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { SecretKind, SecretPlace, SeenSecrets } from '@claudescope/shared';
import { findSecrets, redactText, SECRET_LINE_PATTERN, SECRET_PATTERNS } from '@claudescope/shared';
import { SCAN_REVISION } from '../../connectors/scan-texts.js';
import type { AgentConnector } from '../../connectors/types.js';
import { getLoaderConnection, queryRows, sqlPath, sqlString } from '../../db/duckdb.js';

/** Files scanned with another revision are scanned again. */
export const SCAN_VERSION: string = createHash('sha1')
  .update(`v${SCAN_REVISION}\n`)
  .update(JSON.stringify(SECRET_PATTERNS, (_, value: unknown) => (value instanceof RegExp ? String(value) : value)))
  .digest('hex');

export interface SecretFinding {
  sessionId: string;
  uuid: string | null;
  ts: string | null;
  forkedFrom: string | null;
  kind: SecretKind;
  place: SecretPlace;
  masked: string;
}

const NEWLINE = 0x0a;
// Half of an emoji, as in cut output, or bytes that are not UTF-8.
const REJECTED_BY_DUCKDB = /\\u[dD][89abAB]|\\u[dD][c-fC-F]|\ufffd/;

async function linesDuckDbRejects(path: string): Promise<string[]> {
  const out: string[] = [];
  const push = (parts: Buffer[]): void => {
    const line = Buffer.concat(parts).toString('utf8');
    if (REJECTED_BY_DUCKDB.test(line)) out.push(line);
  };
  let pending: Buffer[] = [];
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) {
    let start = 0;
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
      push([...pending, chunk.subarray(start, end)]);
      pending = [];
      start = end + 1;
    }
    pending.push(chunk.subarray(start));
  }
  push(pending);
  return out;
}

/** Holds every line with a secret, and some without. */
async function linesToCheck(linesPath: string): Promise<string[]> {
  const rows = await queryRows(
    await getLoaderConnection(),
    `SELECT json::VARCHAR AS line
     FROM read_ndjson_objects(${sqlPath(linesPath)}, format='newline_delimited', maximum_object_size=268435456, ignore_errors=true)
     WHERE json IS NULL OR regexp_matches(json::VARCHAR, ${sqlString(SECRET_LINE_PATTERN)})`,
  );
  const lines = rows.flatMap((r) => (r.line == null ? [] : [String(r.line)]));
  return lines.length === rows.length ? lines : [...lines, ...(await linesDuckDbRejects(linesPath))];
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export interface FileScan {
  findings: SecretFinding[];
  /** Files that could not be read, so that findings can be missing. */
  unread: string[];
}

/**
 * `lines` is a file with the lines to scan, such as only the ones that were added. Without it, the whole transcript
 * is scanned, and prepared first if it has to be.
 */
export async function scanFile(
  connector: AgentConnector,
  filePath: string,
  lines?: string,
): Promise<FileScan> {
  const { linesPath, isReady, textsOf } = connector.secretScan;
  const unread = lines || isReady(filePath) ? [] : ((await connector.prepare?.(filePath)) ?? []);
  const found = new Map<string, SecretFinding>();
  for (const line of await linesToCheck(lines ?? linesPath(filePath))) {
    await nextTurn();
    const record = textsOf(parseLine(line));
    if (!record) continue;
    const { sessionId, uuid, ts, forkedFrom } = record;
    const seen: SeenSecrets = new Map();
    for (const { place, strings } of record.texts) {
      for (const secret of strings.flatMap((text) => findSecrets(text, seen))) {
        const finding = { sessionId, uuid, ts, forkedFrom, ...secret, place };
        found.set(JSON.stringify(finding), finding);
      }
    }
  }
  return { findings: [...found.values()], unread };
}

/** Null when the file could not be scanned, which must not cost it its place in the index. */
export async function tryScanFile(...args: Parameters<typeof scanFile>): Promise<FileScan | null> {
  try {
    return await scanFile(...args);
  } catch (err) {
    // The error can quote the transcript.
    console.warn(`claudescope: could not scan ${args[1]} for secrets: ${redactText(String(err))}`);
    return null;
  }
}
