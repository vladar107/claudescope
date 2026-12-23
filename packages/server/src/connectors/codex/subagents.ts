import { basename, join } from 'node:path';
import { codexHome } from '../../settings.js';
import { filesIn, readTomlFile, repoConfigsIn } from '../extensions/config-files.js';
import { rec, str } from '../json.js';
import { isoMtime, resolveReal } from '../skill-md.js';
import type { SubagentEntry } from '../types.js';

function entryFor(file: string, origin: SubagentEntry['origin']): SubagentEntry | null {
  const parsed = readTomlFile(file);
  if (parsed === undefined) return null;
  const toml = rec(parsed);
  const stem = basename(file, '.toml');
  const name = str(toml.name).trim() || stem;
  const description = str(toml.description).trim();
  const model = str(toml.model).trim();
  try {
    return {
      name,
      aliases: name === stem ? [] : [stem],
      ...(description ? { description } : {}),
      ...(model ? { model } : {}),
      origin,
      path: file,
      realPath: resolveReal(file),
      updatedAt: isoMtime(file),
    };
  } catch {
    return null;
  }
}

export function codexSubagents(): SubagentEntry[] {
  return filesIn(join(codexHome(), 'agents'), '.toml').flatMap((file) => entryFor(file, 'user') ?? []);
}

export function codexProjectSubagents(projectDir: string): SubagentEntry[] {
  return repoConfigsIn(join(projectDir, '.codex', 'agents'), '.toml').flatMap((file) => entryFor(file, 'project') ?? []);
}
