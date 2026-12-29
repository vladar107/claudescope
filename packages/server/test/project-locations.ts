export interface ProjectLocations {
  skillDirs: readonly string[];
  recursiveSkillDirs?: readonly string[];
  mcpFiles: readonly string[];
  // Example files and sources of the three newer kinds. An absent list means the connector has no such hook.
  subagentFiles?: readonly string[];
  hookFiles?: readonly string[];
  pluginSources?: readonly string[];
}

const OPENCODE_CONFIGS = ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'];
const CLAUDE_SETTINGS = ['.claude/settings.json', '.claude/settings.local.json'];
const COPILOT_SETTINGS = ['.github/copilot/settings.json', '.github/copilot/settings.local.json'];

// Every connector states its in-repo locations here, or an explicit empty list when it has none.
export const PROJECT_LOCATIONS: Record<string, ProjectLocations> = {
  'claude-code': {
    skillDirs: ['.claude/skills'],
    mcpFiles: ['.mcp.json'],
    subagentFiles: ['.claude/agents/top.md', '.claude/agents/group/deep.md'],
    hookFiles: CLAUDE_SETTINGS,
    pluginSources: CLAUDE_SETTINGS,
  },
  codex: {
    skillDirs: ['.agents/skills'],
    mcpFiles: ['.codex/config.toml'],
    subagentFiles: ['.codex/agents/top.toml'],
    hookFiles: ['.codex/hooks.json', '.codex/config.toml'],
    pluginSources: ['.codex/config.toml'],
  },
  opencode: {
    skillDirs: ['.opencode/skills', '.opencode/skill', '.claude/skills', '.agents/skills'],
    mcpFiles: OPENCODE_CONFIGS,
    subagentFiles: ['.opencode/agents/top.md', '.opencode/agent/one.md', ...OPENCODE_CONFIGS],
    pluginSources: [
      '.opencode/plugins/a.ts',
      '.opencode/plugins/b.js',
      '.opencode/plugin/c.ts',
      '.opencode/plugin/d.js',
      ...OPENCODE_CONFIGS,
    ],
  },
  pi: {
    skillDirs: ['.pi/skills', '.agents/skills'],
    recursiveSkillDirs: ['.pi/skills'],
    mcpFiles: ['.pi/mcp.json'],
    subagentFiles: ['.pi/agents/top.md', '.pi/agents/group/deep.md'],
    pluginSources: ['.pi/settings.json', '.pi/extensions/ext.ts'],
  },
  copilot: {
    skillDirs: ['.github/skills', '.agents/skills', '.claude/skills'],
    mcpFiles: ['.mcp.json', '.github/mcp.json'],
    subagentFiles: ['.github/agents/top.agent.md', '.github/agents/plain.md'],
    hookFiles: ['.github/hooks/a.json', ...COPILOT_SETTINGS, ...CLAUDE_SETTINGS],
    pluginSources: [...COPILOT_SETTINGS, ...CLAUDE_SETTINGS],
  },
  antigravity: {
    skillDirs: ['.agents/skills'],
    mcpFiles: ['.agents/mcp_config.json'],
    subagentFiles: ['.agents/agents/top.md', '.agents/agents/boxed/agent.md'],
    // `tools/registered` is a plugin that the repository's `.agents/plugins.json` registers.
    hookFiles: ['.agents/hooks.json', '.agents/plugins/kept/hooks.json', 'tools/registered/hooks.json'],
    pluginSources: ['.agents/plugins/kept', 'tools/registered'],
  },
  grok: {
    skillDirs: ['.grok/skills', '.agents/skills', '.claude/skills'],
    mcpFiles: ['.grok/config.toml', '.mcp.json', '.cursor/mcp.json'],
    subagentFiles: ['.grok/agents/top.md'],
    hookFiles: [
      '.grok/hooks/a.json',
      '.claude/settings.json',
      '.grok/plugins/kept/hooks/hooks.json',
      '.claude/plugins/also-kept/hooks/hooks.json',
      'tools/grok-registered/hooks/hooks.json',
    ],
    // `tools/grok-registered` is a plugin that the repository's `[plugins].paths` names.
    pluginSources: ['.grok/config.toml', '.grok/plugins/kept', '.claude/plugins/also-kept', 'tools/grok-registered'],
  },
  junie: {
    skillDirs: ['.junie/skills', '.agents/skills'],
    mcpFiles: ['.junie/mcp/mcp.json'],
    subagentFiles: ['.junie/agents/top.md', '.junie/agents/group/deep.md'],
    pluginSources: ['.junie/extensions.json'],
  },
  freehand: { skillDirs: ['.agents/skills', '.freehand/skills'], mcpFiles: [] },
};

const union = (pick: (l: ProjectLocations) => readonly string[]): string[] => [
  ...new Set(Object.values(PROJECT_LOCATIONS).flatMap(pick)),
];

export const ALL_PROJECT_SKILL_DIRS = union((l) => l.skillDirs);
export const ALL_PROJECT_MCP_FILES = union((l) => l.mcpFiles);
export const ALL_PROJECT_SUBAGENT_FILES = union((l) => l.subagentFiles ?? []);
export const ALL_PROJECT_HOOK_FILES = union((l) => l.hookFiles ?? []);
export const ALL_PROJECT_PLUGIN_SOURCES = union((l) => l.pluginSources ?? []);
// Plugins the repository itself holds: a directory, not a file, with its own hooks and MCP servers.
export const KEPT_PLUGINS = ALL_PROJECT_PLUGIN_SOURCES.filter((source) => /[/-](kept|registered)$/.test(source));
