import type { ContentBlock, ImageBlock, ThreadBlock, ThreadItem } from '@claudescope/shared';
import { connectorById } from '../../connectors/registry.js';
import { SERVED_IMAGE_TYPES } from '../../connectors/safe-image.js';
import { getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { readablePaths } from '../kept/select.js';
import { assembleThread } from './parser.js';

const RECENT_MS = 30_000;
// Bounds the heap while one file is read. The largest transcript seen holds about 700 MB of images.
const READ_IMAGE_CHARS = 1.5e9;

interface StoredImage {
  mediaType: string;
  data: string;
}

function storedImage(value: unknown): StoredImage | null {
  const block = value as ImageBlock | null | undefined;
  if (block?.type !== 'image' || !block.source) return null;
  const { source } = block;
  const [, mediaType, data] =
    source.type === 'base64'
      ? [null, source.media_type, source.data]
      : (/^data:([^;,]+);base64,(.*)$/s.exec(source.url ?? '') ?? []);
  return mediaType !== undefined && data !== undefined && SERVED_IMAGE_TYPES.has(mediaType) ? { mediaType, data } : null;
}

function mapImages(block: ThreadBlock, at: number, link: (position: string, image: StoredImage) => ImageBlock): ThreadBlock {
  if (block.kind === 'attachment') {
    const image = storedImage(block.attachment);
    return image ? { ...block, attachment: link(String(at), image) } : block;
  }
  if (block.kind !== 'tool' || !block.result) return block;
  const content = block.result.content.map((part, i): ContentBlock => {
    const image = storedImage(part);
    return image ? link(`${at}.${i}`, image) : part;
  });
  return { ...block, result: { ...block.result, content } };
}

export interface ImageRef {
  uuid: string;
  position: string;
  agentId?: string;
}

// Screenshots can add up to hundreds of megabytes, more than one JSON response can hold.
export function linkImages(thread: ThreadItem[], agentId: string | undefined, urlOf: (ref: ImageRef) => string): ThreadItem[] {
  return thread.map((item) => {
    const link = (position: string): ImageBlock => ({
      type: 'image',
      source: { type: 'url', url: urlOf({ uuid: item.uuid, position, agentId }) },
    });
    return { ...item, blocks: item.blocks.map((b, at) => mapImages(b, at, link)) };
  });
}

interface ServedImage {
  mediaType: string;
  bytes: Buffer;
}

type FileImages = Map<string, ServedImage>;
const imageKey = ({ agentId, uuid, position }: ImageRef): string => JSON.stringify([agentId ?? null, uuid, position]);

async function readImages(connectorId: string | null, sessionId: string, paths: string[]): Promise<FileImages> {
  const { mainEvents, subagents } = await connectorById(connectorId).loadSession(sessionId, paths, {
    imageChars: READ_IMAGE_CHARS,
  });
  const images: FileImages = new Map();
  for (const { agentId, events } of [{ agentId: undefined, events: mainEvents }, ...subagents]) {
    for (const { uuid, blocks } of assembleThread(events)) {
      blocks.forEach((block, at) =>
        mapImages(block, at, (position, { mediaType, data }) => {
          if (data) images.set(imageKey({ agentId, uuid, position }), { mediaType, bytes: Buffer.from(data, 'base64') });
          return { type: 'image', source: { type: 'url', url: '' } };
        }),
      );
    }
  }
  return images;
}

const reading = new Map<string, Promise<FileImages>>();
let lastRead: Promise<unknown> = Promise.resolve();
let recent: { sessionId: string; images: FileImages } | undefined;
let recentTimer: NodeJS.Timeout | undefined;

// A page asks for many images of the same file at once. Files are read one after the other, to
// bound the memory.
function imagesOf(connectorId: string | null, sessionId: string, paths: string[]): Promise<FileImages> {
  const key = JSON.stringify([sessionId, paths]);
  let running = reading.get(key);
  if (!running) {
    running = lastRead.then(() => readImages(connectorId, sessionId, paths)).finally(() => reading.delete(key));
    reading.set(key, running);
    const done = (): void => {};
    lastRead = running.then(done, done);
  }
  return running;
}

function keepForNextRequests(sessionId: string, images: FileImages): void {
  recent = { sessionId, images };
  clearTimeout(recentTimer);
  recentTimer = setTimeout(() => (recent = undefined), RECENT_MS).unref();
}

export async function loadSessionImage(sessionId: string, ref: ImageRef): Promise<ServedImage | null> {
  const key = imageKey(ref);
  const cached = recent?.sessionId === sessionId ? recent.images.get(key) : undefined;
  if (cached) return cached;

  const id = sqlString(sessionId);
  const files = await queryRows(
    await getConnection(),
    `
    WITH turn_files AS (
      SELECT DISTINCT file_path FROM events WHERE session_id = ${id} AND uuid = ${sqlString(ref.uuid)}
    )
    SELECT f.path, f.connector_id
    FROM files f LEFT JOIN turn_files t ON t.file_path = f.path
    WHERE f.session_id = ${id}
    ORDER BY t.file_path DESC NULLS LAST, f.mtime_ms DESC, f.path
    `,
  );
  if (files.length === 0) return null;
  const connectorId = files[0]?.connector_id != null ? String(files[0].connector_id) : null;
  const paths = readablePaths(connectorById(connectorId), files.map((f) => String(f.path)));
  // One file at a time, because a session can span gigabytes. All of them together only when a
  // tool call and its result are in different files.
  for (const attempt of paths.length > 1 ? [...paths.map((p) => [p]), paths] : [paths]) {
    const images = await imagesOf(connectorId, sessionId, attempt);
    const image = images.get(key);
    if (!image) continue;
    keepForNextRequests(sessionId, images);
    return image;
  }
  return null;
}
