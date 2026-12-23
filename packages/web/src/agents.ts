interface AgentIdentity {
  label: string;
  // Badge border and background; the text and the charts use `dark` or `light`, by theme.
  tint: string;
  dark: string;
  light: string;
}

const AGENTS: Record<string, AgentIdentity> = {
  'claude-code': { label: 'Claude', tint: '#d97757', dark: '#e8896b', light: '#bf4722' },
  codex: { label: 'Codex', tint: '#10a37f', dark: '#2cc4a0', light: '#0a7a5e' },
  junie: { label: 'Junie', tint: '#3fb950', dark: '#56d964', light: '#1a7f37' },
  pi: { label: 'pi', tint: '#8957e5', dark: '#a371f7', light: '#6e40c9' },
  opencode: { label: 'opencode', tint: '#e3b341', dark: '#e3b341', light: '#9e6a03' },
  copilot: { label: 'Copilot', tint: '#0969da', dark: '#58a6ff', light: '#0969da' },
  antigravity: { label: 'Antigravity', tint: '#8ab4f8', dark: '#8ab4f8', light: '#1a73e8' },
  grok: { label: 'Grok', tint: '#9da7b3', dark: '#c4cdd6', light: '#40484f' },
  freehand: { label: 'FreeHand', tint: '#db61a2', dark: '#f778ba', light: '#bf3989' },
};

export function agentIdentity(id: string): AgentIdentity | undefined {
  return Object.hasOwn(AGENTS, id) ? AGENTS[id] : undefined;
}

export function agentLabel(id: string): string {
  return agentIdentity(id)?.label ?? id;
}
