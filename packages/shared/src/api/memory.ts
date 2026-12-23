export type MemoryProvenance = 'user-authored' | 'agent-authored';

export type MemoryKind = 'fact' | 'document';

export interface MemorySource {
  provenance: MemoryProvenance;
  kind: MemoryKind;
  title: string;
  description?: string;
  category?: string;
  markdown: string;
  sourcePath: string;
  updatedAt: string;
  originSessionId?: string;
  relatedNames?: string[];
  empty?: boolean;
}

export interface GlobalMemory {
  connectorId: string;
  label: string;
  sources: MemorySource[];
}

export interface ProjectAgentMemory {
  connectorId: string;
  label: string;
  sources: MemorySource[];
}

export interface ProjectMemory {
  projectId: string;
  displayName?: string;
  byAgent: ProjectAgentMemory[];
}

export interface ProjectMemorySummary {
  projectId: string;
  displayName: string;
  counts: { connectorId: string; count: number }[];
}

export interface MemoryPreview {
  title: string;
  category?: string;
  description?: string;
  provenance: MemoryProvenance;
  kind: MemoryKind;
  scope: 'global' | 'project';
}

export interface MemoryConnectorOverview {
  connectorId: string;
  label: string;
  supported: boolean;
  globalFiles: number;
  projectsWithFacts: number;
  totalFacts: number;
  preview?: MemoryPreview;
}

export interface MemoryResponse {
  global: GlobalMemory[];
  projects: ProjectMemorySummary[];
  connectors: MemoryConnectorOverview[];
}

export type ProjectMemoryResponse = ProjectMemory;
