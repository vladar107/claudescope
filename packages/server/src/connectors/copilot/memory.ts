import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { MemorySource } from '@claudescope/shared';
import { copilotHome } from '../../settings.js';
import { contractHome } from '../../util/paths.js';

export function copilotGlobalMemory(): MemorySource[] {
  const path = join(copilotHome(), 'copilot-instructions.md');
  try {
    const markdown = readFileSync(path, 'utf8');
    if (!markdown.trim()) return [];
    return [
      {
        provenance: 'user-authored',
        kind: 'document',
        title: 'copilot-instructions.md (global)',
        markdown,
        sourcePath: contractHome(path),
        updatedAt: new Date(statSync(path).mtimeMs).toISOString(),
      },
    ];
  } catch {
    return [];
  }
}
