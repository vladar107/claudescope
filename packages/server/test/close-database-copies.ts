/**
 * Closes the copies of other apps' databases that connectors still have open, as Windows cannot delete an open file.
 * It finds them by their exit listener: that covers every instance of the module after `vi.resetModules`, and loads none.
 */
export function closeDatabaseCopies(): void {
  for (const listener of process.listeners('exit')) if (listener.name === 'closeSharedCopies') listener(0);
}
