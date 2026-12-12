/**
 * The V4A `apply_patch` envelope (Codex, and FreeHand's legacy tool) →
 * canonical `Write` / `Edit` / `MultiEdit` blocks, the names and `file_path`
 * input the Files-changed tab keys off.
 */

import type { ToolUseBlock } from '@claudescope/shared';

interface Hunk {
  oldText: string;
  newText: string;
}

export interface PatchFile {
  op: 'add' | 'update' | 'delete';
  path: string;
  hunks: Hunk[];
}

/**
 * Parse a V4A `apply_patch` envelope (`*** Begin Patch` / `*** Add File:` /
 * `*** Update File:` (+ optional `*** Move to:`) / `*** Delete File:` /
 * `*** End Patch`) into per-file sections. Within a section, `@@` starts a hunk
 * (content may also start one implicitly), ` ` = context, `-` = removed,
 * `+` = added — the same hunk semantics as the opencode connector's unified-diff
 * parser. Returns `[]` when the text isn't a patch (the caller then falls back to
 * a raw passthrough block).
 */
export function parseApplyPatch(patch: string): PatchFile[] {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  if (!lines.some((l) => l.startsWith('*** Begin Patch'))) return [];
  const files: PatchFile[] = [];
  // Holders (not bare `let`s) so reads aren't reset by closure mutation in CFA.
  const fileRef: { cur: PatchFile | null } = { cur: null };
  const hunkRef: { cur: { old: string[]; neu: string[] } | null } = { cur: null };
  const flushHunk = (): void => {
    if (fileRef.cur && hunkRef.cur) {
      fileRef.cur.hunks.push({
        oldText: hunkRef.cur.old.join('\n'),
        newText: hunkRef.cur.neu.join('\n'),
      });
    }
    hunkRef.cur = null;
  };
  const openFile = (op: PatchFile['op'], path: string): void => {
    flushHunk();
    fileRef.cur = { op, path: path.trim(), hunks: [] };
    files.push(fileRef.cur);
  };
  for (const line of lines) {
    if (line.startsWith('*** Begin Patch') || line.startsWith('*** End Patch')) {
      flushHunk();
      fileRef.cur = null;
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\*\*\* Add File: (.+)$/))) {
      openFile('add', m[1]!);
      continue;
    }
    if ((m = line.match(/^\*\*\* Update File: (.+)$/))) {
      openFile('update', m[1]!);
      continue;
    }
    if ((m = line.match(/^\*\*\* Delete File: (.+)$/))) {
      openFile('delete', m[1]!);
      continue;
    }
    if ((m = line.match(/^\*\*\* Move to: (.+)$/))) {
      // A rename: the Files-changed tab should show the resulting path.
      if (fileRef.cur) fileRef.cur.path = m[1]!.trim();
      continue;
    }
    if (line.startsWith('*** ')) continue; // e.g. `*** End of File`
    if (!fileRef.cur || fileRef.cur.op === 'delete') continue;
    if (line.startsWith('@@')) {
      flushHunk();
      hunkRef.cur = { old: [], neu: [] };
      continue;
    }
    const tag = line[0];
    if (tag !== ' ' && tag !== '-' && tag !== '+') continue;
    if (!hunkRef.cur) hunkRef.cur = { old: [], neu: [] }; // implicit hunk (V4A allows no `@@`)
    const body = line.slice(1);
    if (tag === ' ') {
      hunkRef.cur.old.push(body);
      hunkRef.cur.neu.push(body);
    } else if (tag === '-') {
      hunkRef.cur.old.push(body);
    } else {
      hunkRef.cur.neu.push(body);
    }
  }
  flushHunk();
  return files.filter((f) => f.path);
}

/** A concise per-file status for a fanned-out apply_patch result (mirrors the
 *  opencode connector — avoids repeating the multi-file summary on every block). */
export function patchFileStatus(f: PatchFile): string {
  const verb = f.op === 'add' ? 'Created' : f.op === 'delete' ? 'Deleted' : 'Updated';
  return `${verb} ${f.path}`;
}

/** One parsed patch file → a canonical Write/Edit/MultiEdit tool_use block
 *  (the names + `file_path` input the Files-changed tab keys off). */
export function patchFileToolUse(f: PatchFile, id: string): ToolUseBlock {
  if (f.op === 'add') {
    const content = f.hunks
      .map((h) => h.newText)
      .filter((t) => t.length > 0)
      .join('\n');
    return { type: 'tool_use', id, name: 'Write', input: { file_path: f.path, content } };
  }
  if (f.op === 'delete') {
    // V4A deletions carry no body, so there is no old content to show — an empty
    // Edit still registers the file in the Files-changed tab.
    return { type: 'tool_use', id, name: 'Edit', input: { file_path: f.path, old_string: '', new_string: '' } };
  }
  const edits = f.hunks.map((h) => ({ old_string: h.oldText, new_string: h.newText }));
  return { type: 'tool_use', id, name: 'MultiEdit', input: { file_path: f.path, edits } };
}
