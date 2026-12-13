import { machinePrefix, manifestKey } from './format.js';
import type { S3Client, S3Object } from './s3.js';

export interface PurgeResult {
  objectsDeleted: number;
  bytesDeleted: number;
}

export class PurgeIncompleteError extends Error {
  constructor(readonly remaining: number) {
    super(`${remaining} uploaded object(s) are still in the bucket after the purge; run it again`);
    this.name = 'PurgeIncompleteError';
  }
}

const DELETE_CONCURRENCY = 8;
const PURGE_ROUNDS = 3;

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
