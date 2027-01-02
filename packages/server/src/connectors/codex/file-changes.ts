import { posix, win32 } from 'node:path';
import { rec, str } from '../json.js';
import { parseHunks } from '../unified-diff.js';
import { parseApplyPatch, type PatchFile } from '../v4a-patch.js';

const fileText = (content: unknown): string => str(content).replace(/\r\n/g, '\n').replace(/\n$/, '');

/** The files of a `FileChange` item, also of one that was declined or failed. */
export function recordedFileChanges(item: Record<string, unknown>): PatchFile[] {
  return Object.entries(rec(item.changes)).flatMap(([path, value]): PatchFile[] => {
    const change = rec(value);
    if (change.type === 'add') {
      return [{ op: 'add', path, hunks: [{ oldText: '', newText: fileText(change.content) }] }];
    }
    if (change.type === 'delete') {
      return [{ op: 'delete', path, hunks: [{ oldText: fileText(change.content), newText: '' }] }];
    }
    if (change.type === 'update') {
      return [{ op: 'update', path: str(change.move_path) || path, hunks: parseHunks(str(change.unified_diff)) }];
    }
    return [];
  });
}

/** Codex runs a patch in the folder of the turn. A Windows session can be read on another system. */
function fullPath(path: string, cwd: string): string {
  const { isAbsolute, resolve } = [path, cwd].some((p) => /^(?:[a-z]:[\\/]|\\\\)/i.test(p)) ? win32 : posix;
  return isAbsolute(cwd) || isAbsolute(path) ? resolve(cwd, path) : path;
}

/** The files of a patch, with full paths as in a `FileChange` record. */
export function patchedFiles(patch: string, cwd: string): PatchFile[] {
  const files = parseApplyPatch(patch);
  // The folder of an environment that the patch names is not recorded.
  if (/^\*\*\* Environment ID: /m.test(patch)) return files;
  return files.map((f) => ({ ...f, path: fullPath(f.path, cwd) }));
}

/** Whether the recorded files are those of the patch of a call. */
export function isRecordOf(recorded: PatchFile[], patch: PatchFile[], cwd: string): boolean {
  const paths = new Set(patch.map((f) => fullPath(f.path, cwd)));
  return recorded.every((f) => paths.has(fullPath(f.path, cwd)));
}
