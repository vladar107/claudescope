import type { AnalyticsScopeQuery } from './analytics.js';

export const INSIGHT_DETECTORS = [
  'repeated-tool-error',
  'denied-calls',
  'interrupts',
  'context-pressure',
  'model-fit',
  'unused-skill',
  'unused-subagent',
  'unused-mcp',
  'leaked-secrets',
] as const;

export type InsightDetectorId = (typeof INSIGHT_DETECTORS)[number];

export type InsightSeverity = 'high' | 'medium' | 'low';

export type HarnessConfigKind = 'instructions' | 'settings' | 'hooks' | 'skills' | 'subagents' | 'mcp';

export interface HarnessConfigTarget {
  kind: HarnessConfigKind;
  scope: 'global' | 'project';
  path: string;
  note?: string;
}

export interface InsightEvidence {
  sessionId: string;
  uuid?: string;
  ts?: string;
  title?: string;
  detail?: string;
}

export interface InsightWeek {
  week: string;
  count: number;
}

export interface InsightFinding {
  detector: InsightDetectorId;
  severity: InsightSeverity;
  title: string;
  detail: string;
  suggestion: string;
  occurrences: number;
  sessions: number;
  weekly: InsightWeek[];
  estimatedSavings?: { tokens?: number; costUsd?: number; basis: string };
  evidence: InsightEvidence[];
  subjects?: string[];
  targets: HarnessConfigTarget[];
}

export interface InsightDetectorStatus {
  detector: InsightDetectorId;
  available: boolean;
  reason?: string;
  /** What the findings of an available detector may miss. */
  note?: string;
}

export interface InsightsQuery extends AnalyticsScopeQuery {
  agent: string;
}

export interface InsightsResponse {
  connectorId: string;
  label: string;
  from: string;
  to: string;
  sessions: number;
  findings: InsightFinding[];
  detectors: InsightDetectorStatus[];
  config: HarnessConfigTarget[];
}
