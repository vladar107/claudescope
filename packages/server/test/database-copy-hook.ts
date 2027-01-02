type Fs = typeof import('node:fs');
type ChildProcess = typeof import('node:child_process');

/** Called with the path of each database file before it is copied, so that a test decides how long that takes and what happens meanwhile. */
export const copying: { before?: (path: string) => void } = {};

// For `vi.mock`. macOS copies a large file with `cp`.
export const hookedFs = (fs: Fs): Fs => ({
  ...fs,
  copyFileSync: (from, ...rest) => {
    copying.before?.(String(from));
    fs.copyFileSync(from, ...rest);
  },
});
export const hookedChildProcess = (childProcess: ChildProcess): ChildProcess => ({
  ...childProcess,
  execFileSync: ((file: string, args: string[], ...rest: []) => {
    if (file === '/bin/cp') copying.before?.(args.at(-2)!);
    return childProcess.execFileSync(file, args, ...rest);
  }) as ChildProcess['execFileSync'],
});
