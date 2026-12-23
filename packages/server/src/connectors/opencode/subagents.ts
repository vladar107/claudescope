import { join } from 'node:path';
import { opencodeConfigDir } from '../../settings.js';
import { readAgentDirs, type AgentDirSpec, type AgentFrontmatter } from '../agent-md.js';
import { rec, str } from '../json.js';
import { projectAgentsIn, readRepoConfig } from '../project-extensions.js';
import { isoMtime, resolveReal } from '../skill-md.js';
import type { SubagentEntry } from '../types.js';
import { OPENCODE_PROJECT_CONFIGS } from './extensions.js';

const CONFIG_FILES = ['opencode.json', 'opencode.jsonc'];

interface ConfigAgent {
  key: string;
  path: string;
  description: string;
  model: string;
  prompt: string;
  excluded: boolean;
}

function configAgents(paths: string[]): ConfigAgent[] {
  const out: ConfigAgent[] = [];
  for (const path of paths) {
    for (const [key, value] of Object.entries(rec(readRepoConfig(path).agent))) {
      const agent = rec(value);
      out.push({
        key,
        path,
        description: str(agent.description).trim(),
        model: str(agent.model).trim(),
        prompt: str(agent.prompt).trim(),
        excluded: agent.mode === 'primary' || agent.disable === true,
      });
    }
  }
  return out;
}

function configEntry(agent: ConfigAgent, origin: SubagentEntry['origin']): SubagentEntry | null {
  try {
    return {
      name: agent.key,
      aliases: [],
      ...(agent.description ? { description: agent.description } : {}),
      ...(agent.model ? { model: agent.model } : {}),
      origin,
      path: agent.path,
      realPath: resolveReal(agent.path),
      updatedAt: isoMtime(agent.path),
    };
  } catch {
    return null;
  }
}

type ReadFiles = (opts: Pick<AgentDirSpec, 'recursive' | 'nameFromFile' | 'include'>) => SubagentEntry[];

function subagentsFrom(
  configPaths: string[],
  origin: SubagentEntry['origin'],
  readFiles: ReadFiles,
): SubagentEntry[] {
  const config = configAgents(configPaths);
  const excluded = new Set(config.filter((a) => a.excluded).map((a) => a.key));
  const include = (fm: AgentFrontmatter, id: string): boolean => {
    if (fm.mode !== 'primary' && fm.disable !== 'true') return true;
    excluded.add(id);
    return false;
  };
  const files = readFiles({ recursive: true, nameFromFile: true, include });

  const out: SubagentEntry[] = [];
  const named = new Set<string>();
  for (const entry of files) {
    if (excluded.has(entry.name) || named.has(entry.name)) continue;
    named.add(entry.name);
    const override = config.find((a) => a.key === entry.name);
    out.push({
      ...entry,
      ...(!entry.description && override?.description ? { description: override.description } : {}),
      ...(!entry.model && override?.model ? { model: override.model } : {}),
    });
  }
  for (const agent of config) {
    if (excluded.has(agent.key) || named.has(agent.key)) continue;
    if (!agent.description && !agent.prompt) continue;
    const entry = configEntry(agent, origin);
    if (!entry) continue;
    named.add(agent.key);
    out.push(entry);
  }
  return out;
}

export function opencodeSubagents(): SubagentEntry[] {
  const home = opencodeConfigDir();
  return subagentsFrom(
    CONFIG_FILES.map((f) => join(home, f)),
    'user',
    (opts) =>
      readAgentDirs(['agent', 'agents'].map((d) => ({ ...opts, dir: join(home, d), origin: 'user' as const }))),
  );
}

export function opencodeProjectSubagents(projectDir: string): SubagentEntry[] {
  return subagentsFrom(
    OPENCODE_PROJECT_CONFIGS.map((rel) => join(projectDir, rel)),
    'project',
    (opts) => projectAgentsIn(projectDir, ['.opencode/agent', '.opencode/agents'], opts),
  );
}
