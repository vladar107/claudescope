const BASE_DELAY_MS = 60_000;
const MAX_DELAY_MS = 3_600_000;

export const retryDelayMs = (attempts: number): number =>
  Math.min(BASE_DELAY_MS * 2 ** (attempts - 1), MAX_DELAY_MS);
