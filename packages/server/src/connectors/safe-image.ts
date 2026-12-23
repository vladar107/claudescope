import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, sep } from 'node:path';
import type { ImageBlock } from '@claudescope/shared';

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export const SERVED_IMAGE_TYPES: ReadonlySet<string> = new Set(Object.values(IMAGE_MIME));

// A symlink in a transcript directory could otherwise expose unrelated files.
export function resolveImageWithin(rootDir: string, candidatePath: string): ImageBlock | null {
  const mime = IMAGE_MIME[extname(candidatePath).toLowerCase()];
  if (!mime) return null;
  let root: string;
  let real: string;
  try {
    root = realpathSync(rootDir);
    real = realpathSync(candidatePath);
  } catch {
    return null;
  }
  if (real !== root && !real.startsWith(root + sep)) return null;
  try {
    if (statSync(real).size > MAX_IMAGE_BYTES) return null;
    const data = readFileSync(real).toString('base64');
    return { type: 'image', source: { type: 'base64', media_type: mime, data } };
  } catch {
    return null;
  }
}
