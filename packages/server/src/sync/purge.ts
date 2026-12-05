/**
 * Delete everything this machine uploaded: every object under its
 * `v1/machines/<id>/` prefix, manifest first (see
 * docs/plans/0113-sync-purge-uploads.md). Callers go through `purgeUploads`
 * in `upload.ts`, which keeps a purge from overlapping a push and resets the
 * push state once the prefix is empty.
 */

import { machinePrefix, manifestKey } from './format.js';
import type { S3Client, S3Object } from './s3.js';

export interface PurgeResult {
  objectsDeleted: number;
  bytesDeleted: number;
}

/** The prefix still held objects after every list-and-delete round. */
export class PurgeIncompleteError extends Error {
  constructor(readonly remaining: number) {
    super(`${remaining} uploaded object(s) are still in the bucket after the purge; run it again`);
    this.name = 'PurgeIncompleteError';
  }
}

/** Deletes in flight at once. */
const DELETE_CONCURRENCY = 8;
/** List-and-delete rounds before a final list that must come back empty. */
const PURGE_ROUNDS = 3;

/**
 * Delete every object under `machineId`'s prefix and confirm with a final
 * list that none is left. The manifest goes first, so a reader stops seeing
 * the machine's files before their segments disappear, and a push refuses to
 * run (`ManifestMissingError`) until a purge cut short is run again. The
 * signal is checked before every S3 call.
 */
export async function purgeMachinePrefix(
  client: S3Client,
  machineId: string,
  signal: AbortSignal | undefined,
): Promise<PurgeResult> {
  const prefix = machinePrefix(machineId);
  const manifest = manifestKey(machineId);
  const result: PurgeResult = { objectsDeleted: 0, bytesDeleted: 0 };
  for (let round = 0; ; round++) {
    signal?.throwIfAborted();
    const objects: S3Object[] = [];
    for await (const page of client.listObjects(prefix)) {
      signal?.throwIfAborted();
      for (const o of page.objects) if (o.key.startsWith(prefix)) objects.push(o);
    }
    if (objects.length === 0) return result;
    if (round === PURGE_ROUNDS) throw new PurgeIncompleteError(objects.length);

    const first = objects.find((o) => o.key === manifest);
    if (first) await deleteOne(client, first, result, signal);
    await deleteAll(
      client,
      objects.filter((o) => o !== first),
      result,
      signal,
    );
  }
}

/** Delete `objects`, {@link DELETE_CONCURRENCY} at a time; the first failure stops new deletes and is rethrown. */
async function deleteAll(
  client: S3Client,
  objects: S3Object[],
  result: PurgeResult,
  signal: AbortSignal | undefined,
): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    for (let o = objects[next++]; o !== undefined && !failure; o = objects[next++]) {
      try {
        await deleteOne(client, o, result, signal);
      } catch (err) {
        failure ??= { error: err };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, objects.length) }, worker));
  if (failure) throw failure.error;
}

async function deleteOne(
  client: S3Client,
  object: S3Object,
  result: PurgeResult,
  signal: AbortSignal | undefined,
): Promise<void> {
  signal?.throwIfAborted();
  await client.deleteObject(object.key);
  result.objectsDeleted++;
  result.bytesDeleted += object.size;
}
