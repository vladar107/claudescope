import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import type { DuckDBConnection } from '@duckdb/node-api';
import type { PricingConfig } from '@claudescope/shared';
import { queryRows, sqlString } from '../../db/duckdb.js';

const CHUNK_BYTES = 1 << 20;
const MAX_ADDED_BYTES = 64 * 1024 * 1024;
const NEWLINE = 0x0a;

export interface FileEnd {
  offset: number;
  checksum: number;
}

/** Every line before the offset is indexed. */
export interface ReadPosition extends FileEnd {
  /** How many events the file has in the index. */
  events: number;
}

export interface TranscriptRead {
  /** The end of the last complete line. */
  end: FileEnd;
  size: number;
  mtimeMs: number;
  /** The complete lines after the given position. Null when the file has to be read in full. */
  added: Buffer | null;
}

export const pricingKey = (pricing: PricingConfig): string =>
  createHash('sha1').update(JSON.stringify(pricing)).digest('hex');

// DuckDB also reads a last line without a newline, if it is complete.
function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Reads the file once: checks that nothing before `from` changed and finds where the file ends now. */
export async function readTranscript(path: string, from: FileEnd | null): Promise<TranscriptRead> {
  const file = await open(path, 'r');
  try {
    const { mtimeMs } = await file.stat();
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let size = 0;
    let checksum = 0;
    let end: FileEnd = { offset: 0, checksum: 0 };
    let added: Buffer[] | null = from ? [] : null;
    let addedBytes = 0;
    for (;;) {
      const untilStart = from && size < from.offset ? from.offset - size : CHUNK_BYTES;
      const { bytesRead } = await file.read(chunk, 0, Math.min(CHUNK_BYTES, untilStart), size);
      if (from && added && size === from.offset && checksum !== from.checksum) added = null;
      if (bytesRead === 0) break;
      const bytes = chunk.subarray(0, bytesRead);
      if (from && added && size >= from.offset) {
        addedBytes += bytesRead;
        if (addedBytes > MAX_ADDED_BYTES) added = null;
        else added.push(Buffer.from(bytes));
      }
      const lineEnd = bytes.lastIndexOf(NEWLINE) + 1;
      if (lineEnd > 0) {
        checksum = crc32(bytes.subarray(0, lineEnd), checksum);
        end = { offset: size + lineEnd, checksum };
      }
      checksum = crc32(bytes.subarray(lineEnd), checksum);
      size += bytesRead;
    }
    if (!from || !added || end.offset < from.offset) return { end, size, mtimeMs, added: null };

    const all = Buffer.concat(added);
    const complete = end.offset - from.offset;
    const unfinished = all.subarray(complete).toString('utf8');
    return { end, size, mtimeMs, added: isJson(unfinished) ? null : all.subarray(0, complete) };
  } finally {
    await file.close();
  }
}

/** After a full load: whether DuckDB can only have read the lines before `end`. */
export async function isWholeFile({ end, size, mtimeMs }: TranscriptRead, path: string): Promise<boolean> {
  if (end.offset !== size) return false;
  const now = await stat(path);
  return now.size === size && now.mtimeMs === mtimeMs;
}

export async function readPositionOf(
  conn: DuckDBConnection,
  path: string,
  pricing: string,
): Promise<ReadPosition | null> {
  const [row] = await queryRows(
    conn,
    `SELECT p.offset_bytes, p.checksum, p.event_count FROM read_positions p
     JOIN files f ON f.path = p.file_path AND f.mtime_ms = p.mtime_ms AND f.size_bytes = p.size_bytes
     WHERE p.file_path = ${sqlString(path)} AND p.pricing = ${sqlString(pricing)}
       AND p.event_count = (SELECT count(*) FROM events WHERE file_path = ${sqlString(path)})`,
  );
  return row
    ? { offset: Number(row.offset_bytes), checksum: Number(row.checksum), events: Number(row.event_count) }
    : null;
}

// Written once per pass, as a statement for every file slows down a first index.
const unsaved = new WeakMap<DuckDBConnection, Map<string, ReadPosition>>();

export function noteReadPosition(conn: DuckDBConnection, path: string, position: ReadPosition): void {
  const noted = unsaved.get(conn) ?? new Map<string, ReadPosition>();
  unsaved.set(conn, noted);
  noted.set(path, position);
}

/** Call it after the files rows are written, so that each position belongs to its row. */
export async function saveReadPositions(conn: DuckDBConnection, pricing: string): Promise<void> {
  const noted = [...(unsaved.get(conn) ?? [])];
  unsaved.delete(conn);
  if (noted.length === 0) return;
  const values = noted.map(
    ([path, { offset, checksum, events }]) => `(${sqlString(path)}, ${offset}, ${checksum}, ${events})`,
  );
  await conn.run(`
    INSERT OR REPLACE INTO read_positions (file_path, mtime_ms, size_bytes, event_count, offset_bytes, checksum, pricing)
    SELECT f.path, f.mtime_ms, f.size_bytes, p.events, p.end_offset, p.checksum, ${sqlString(pricing)}
    FROM (VALUES ${values.join(', ')}) AS p(path, end_offset, checksum, events) JOIN files f ON f.path = p.path
  `);
}

/** Call it before the rows of these files change: a crash halfway must leave no position. */
export async function forgetReadPositions(conn: DuckDBConnection, paths: string[]): Promise<void> {
  for (const path of paths) unsaved.get(conn)?.delete(path);
  await conn.run(`DELETE FROM read_positions WHERE file_path IN (${paths.map(sqlString).join(', ')})`);
}
