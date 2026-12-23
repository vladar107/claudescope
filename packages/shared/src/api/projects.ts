export interface AgentBreakdown {
  connectorId: string;
  sessionCount: number;
  totalTokens: number;
  totalCostUsd: number;
}

export interface SurfaceBreakdown {
  surface: string;
  sessionCount: number;
}

export interface MachineBreakdown {
  machineId: string;
  machineName?: string;
  sessionCount: number;
}

export interface ProjectMeta {
  id: string;
  cwd: string;
  displayName: string;
  sessionCount: number;
  totalTokens: number;
  totalCostUsd: number;
  lastActive: string;
  connectorIds: string[];
  agents: AgentBreakdown[];
  surfaces: SurfaceBreakdown[];
  machines: MachineBreakdown[];
  sources?: ProjectSource[];
}

export type ProjectLinkKind = 'manual' | 'home-path';

export interface ProjectSource {
  machineId: string;
  machineName: string;
  isLocal: boolean;
  cwd: string;
  link?: ProjectLinkKind;
  rule?: 'link' | 'separate';
}

export interface ProjectLinkRequest {
  machineId: string;
  remoteCwd: string;
  localCwd: string | null;
}

export interface ProjectLinkResponse {
  projectId: string;
}

export interface MachineInfo {
  id: string;
  name: string;
  isLocal: boolean;
}

export type MachinesResponse = MachineInfo[];

export type ProjectsResponse = ProjectMeta[];
