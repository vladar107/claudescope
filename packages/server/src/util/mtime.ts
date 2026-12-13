const WRAPPED_PRE_EPOCH_MS = 2 ** 31 * 1000;

// Node on Windows wraps pre-1970 timestamps into unsigned 32-bit seconds.
export function isPreEpochMtime(mtimeMs: number): boolean {
  return mtimeMs < 0 || (process.platform === 'win32' && mtimeMs >= WRAPPED_PRE_EPOCH_MS);
}
