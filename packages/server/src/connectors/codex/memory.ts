import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { MemorySource } from '@claudescope/shared';
import { codexHome } from '../../settings.js';
import { contractHome } from '../../util/paths.js';

function readSource(
  path: string,
  base: Pick<MemorySource, 'provenance' | 'kind' | 'title'>,
): MemorySource | undefined {
  try {
    const markdown = readFileSync(path, 'utf8');
    if (!markdown.trim()) return undefined;
    return {
      ...base,
      markdown,
      sourcePath: contractHome(path),
      updatedAt: new Date(statSync(path).mtimeMs).toISOString(),
    };
  } catch {
    return undefined;
  }
}

export function codexGlobalMemory(): MemorySource[] {
  const out: MemorySource[] = [];

  const agents = readSource(join(codexHome(), 'AGENTS.md'), {
    provenance: 'user-authored',
    kind: 'document',
    title: 'AGENTS.md (global)',
  });
  if (agents) out.push(agents);

  const memoriesDir = join(codexHome(), 'memories');
  const handbook = readSource(join(memoriesDir, 'MEMORY.md'), {
    provenance: 'agent-authored',
    kind: 'document',
    title: 'Codex memory handbook',
  });
  if (handbook) out.push(handbook);

  const summary = readSource(join(memoriesDir, 'memory_summary.md'), {
    provenance: 'agent-authored',
    kind: 'document',
    title: 'Codex memory summary',
  });
  if (summary) out.push(summary);

  return out;
}
