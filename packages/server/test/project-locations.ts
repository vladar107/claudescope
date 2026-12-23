export interface ProjectLocations {
  skillDirs: readonly string[];
  recursiveSkillDirs?: readonly string[];
  mcpFiles: readonly string[];
}

// Every connector states its in-repo locations here, or an explicit empty list when it has none.
export const PROJECT_LOCATIONS: Record<string, ProjectLocations> = {
  'claude-code': { skillDirs: ['.claude/skills'], mcpFiles: ['.mcp.json'] },
  codex: { skillDirs: ['.agents/skills'], mcpFiles: ['.codex/config.toml'] },
  opencode: {
    skillDirs: ['.opencode/skills', '.opencode/skill', '.claude/skills', '.agents/skills'],
    mcpFiles: ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'],
  },
  pi: { skillDirs: ['.pi/skills', '.agents/skills'], recursiveSkillDirs: ['.pi/skills'], mcpFiles: ['.pi/mcp.json'] },
  copilot: {
    skillDirs: ['.github/skills', '.agents/skills', '.claude/skills'],
    mcpFiles: ['.mcp.json', '.github/mcp.json'],
  },
  antigravity: { skillDirs: ['.agents/skills'], mcpFiles: ['.agents/mcp_config.json'] },
  grok: {
    skillDirs: ['.grok/skills', '.agents/skills', '.claude/skills'],
    mcpFiles: ['.grok/config.toml', '.mcp.json', '.cursor/mcp.json'],
  },
  junie: { skillDirs: ['.junie/skills', '.agents/skills'], mcpFiles: ['.junie/mcp/mcp.json'] },
  freehand: { skillDirs: ['.agents/skills', '.freehand/skills'], mcpFiles: [] },
};

const union = (pick: (l: ProjectLocations) => readonly string[]): string[] => [
  ...new Set(Object.values(PROJECT_LOCATIONS).flatMap(pick)),
];

export const ALL_PROJECT_SKILL_DIRS = union((l) => l.skillDirs);
export const ALL_PROJECT_MCP_FILES = union((l) => l.mcpFiles);
