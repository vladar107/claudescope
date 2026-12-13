import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { MemorySource } from '@claudescope/shared';
import type { AgentMemoryDir } from '../types.js';
import { claudeHome, claudeProjectsDir } from '../../settings.js';
import { contractHome } from '../../util/paths.js';

export function memorySlugForCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

interface Frontmatter {
  name?: string;
  description?: string;
  type?: string;
  originSessionId?: string;
}

function parseFrontmatter(raw: string): { fm: Frontmatter; body: string } {
  const lines = raw.split('\n');
  if (lines[0]?.trim() !== '---') return { fm: {}, body: raw };

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) return { fm: {}, body: raw };

  const fm: Frontmatter = {};
  const assign = (key: string, value: string): void => {
    const v = value.trim().replace(/^["']|["']$/g, '');
    if (!v) return;
    switch (key) {
      case 'name':
        fm.name = v;
        break;
      case 'description':
        fm.description = v;
        break;
      case 'type':
        fm.type = v;
        break;
      case 'originSessionId':
        fm.originSessionId = v;
        break;
      default:
        break;
    }
  };

  for (let i = 1; i < end; i++) {
    const m = (lines[i] ?? '').match(/^\s*([A-Za-z_][\w]*)\s*:\s*(.*)$/);
    if (m) assign(m[1] as string, m[2] as string);
  }

  const body = lines.slice(end + 1).join('\n').replace(/^\n+/, '');
  return { fm, body };
}

function relatedNames(body: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /\[\[([^\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const name = (m[1] as string).trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

export function globalMemory(): MemorySource[] {
  const path = join(claudeHome(), 'CLAUDE.md');
  try {
    const markdown = readFileSync(path, 'utf8');
    if (!markdown.trim()) return [];
    return [
      {
        provenance: 'user-authored',
        kind: 'document',
        title: 'CLAUDE.md (global)',
        markdown,
        sourcePath: contractHome(path),
        updatedAt: new Date(statSync(path).mtimeMs).toISOString(),
      },
    ];
  } catch {
    return [];
  }
}

function readFact(dir: string, fileName: string): MemorySource | null {
  if (!fileName.endsWith('.md') || fileName === 'MEMORY.md') return null;
  const path = join(dir, fileName);
  try {
    const raw = readFileSync(path, 'utf8');
    const updatedAt = new Date(statSync(path).mtimeMs).toISOString();
    const { fm, body } = parseFrontmatter(raw);
    return {
      provenance: 'agent-authored',
      kind: 'fact',
      title: fm.name ?? fileName.replace(/\.md$/, ''),
      ...(fm.description ? { description: fm.description } : {}),
      ...(fm.type ? { category: fm.type } : {}),
      markdown: body,
      sourcePath: contractHome(path),
      updatedAt,
      ...(fm.originSessionId ? { originSessionId: fm.originSessionId } : {}),
      relatedNames: relatedNames(body),
    };
  } catch {
    return null;
  }
}

export function projectMemory(): AgentMemoryDir[] {
  const projectsDir = claudeProjectsDir();
  let projectDirs: import('node:fs').Dirent[];
  try {
    projectDirs = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const dirs: AgentMemoryDir[] = [];
  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory()) continue;
    const memDir = join(projectsDir, projectDir.name, 'memory');

    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(memDir, { withFileTypes: true });
    } catch {
      continue;
    }

    const facts: MemorySource[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fact = readFact(memDir, entry.name);
      if (fact) facts.push(fact);
    }
    if (facts.length > 0) dirs.push({ slug: projectDir.name, facts });
  }
  return dirs;
}
