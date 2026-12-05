/** File mtime helpers shared by the indexer and the sync upload. */

const WRAPPED_PRE_EPOCH_MS = 2 ** 31 * 1000;

/**
 * Whether a stat'ed mtime is a time before 1970. Node on Windows (22 and 24)
 * reports one with its seconds wrapped to an unsigned 32-bit value, so a day
 * before 1970 reads as 2106, never negative. There a time at or past 2^31
 * seconds (2038-01-19) is therefore taken as a wrapped pre-1970 one.
 */
export function isPreEpochMtime(mtimeMs: number): boolean {
  return mtimeMs < 0 || (process.platform === 'win32' && mtimeMs >= WRAPPED_PRE_EPOCH_MS);
}
