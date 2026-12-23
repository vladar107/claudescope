import type { CSSProperties } from 'react';
import { agentIdentity, agentLabel } from '../agents.js';

export interface AgentBadgeProps {
  connectorId: string;
}

function badgeColors(connectorId: string): CSSProperties | undefined {
  const agent = agentIdentity(connectorId);
  if (!agent) return undefined;
  return {
    '--tv-agent-tint': agent.tint,
    '--tv-agent-dark': agent.dark,
    '--tv-agent-light': agent.light,
  } as CSSProperties;
}

export function AgentBadge({ connectorId }: AgentBadgeProps) {
  const colors = badgeColors(connectorId);
  return (
    <span
      className={`tv-chip tv-chip--agent${colors ? ' tv-chip--agent-known' : ''}`}
      style={colors}
      title={`Agent: ${agentLabel(connectorId)}`}
    >
      {agentLabel(connectorId)}
    </span>
  );
}
