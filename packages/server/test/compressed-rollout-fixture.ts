import { readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export interface ZstdOptions {
  /** Whether the header holds the size of the content. */
  sized?: boolean;
  checksum?: boolean;
}

export function zst(content: string | Buffer, { sized = true, checksum = false }: ZstdOptions = {}): Buffer {
  const packed = zstdCompressSync(content, {
    params: { [constants.ZSTD_c_contentSizeFlag]: Number(sized), [constants.ZSTD_c_checksumFlag]: Number(checksum) },
  });
  if ((packed[4]! & 0xe0) !== 0 !== sized) throw new Error('zstd wrote another header than the test needs');
  return packed;
}

/** As Codex does it: the new file gets the time of the old one, which goes last. */
function replaceRollout(from: string, to: string, content: Buffer): void {
  const { atime, mtime } = statSync(from);
  writeFileSync(to, content);
  utimesSync(to, atime, mtime);
  rmSync(from);
}

export const packedPath = (path: string): string => `${path}.zst`;

export const compressRollout = (path: string, opts?: ZstdOptions): void =>
  replaceRollout(path, packedPath(path), zst(readFileSync(path), opts));

export const restoreRollout = (path: string): void =>
  replaceRollout(packedPath(path), path, zstdDecompressSync(readFileSync(packedPath(path))));

/** Changes the bytes of a file and nothing that a look at it from outside tells, except the size. */
export function overwrite(path: string, content: Buffer): void {
  const { atime, mtime } = statSync(path);
  writeFileSync(path, content);
  utimesSync(path, atime, mtime);
}

/** The `.jsonl` paths of the rollouts below a folder, compressed or not. */
export const rolloutsIn = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /^rollout-.*\.jsonl(\.zst)?$/.test(e.name))
    .map((e) => join(e.parentPath, e.name.replace(/\.zst$/, '')))
    .sort();

export const GARBAGE = Buffer.from('this is no zstd frame, only some text that took its place\n'.repeat(4));
