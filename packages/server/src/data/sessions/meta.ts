import type { SessionMeta } from '@claudescope/shared';
import { isZeroRated } from '@claudescope/shared';
import { readRow, toIso } from '../../db/row.js';
import { DEFAULT_CONNECTOR_ID, hasCompactionSignal, hasPromptSizedUsage, hasSurfaceSignal } from '../agents/capabilities.js';
import { isKeptSession } from '../kept/sessions.js';
import { getKnownMachines } from '../projects/machines.js';
import { contextWindowFor, loadPricing } from '../pricing/rates.js';
import { displayNameFromCwd, projectIdFromCwd } from '../projects/id.js';

export function rowToSessionMeta(r: Record<string, unknown>): SessionMeta {
  const rd = readRow(r, 'sessions');
  const cwd = rd.str('project_cwd');
  const modelsStr = rd.str('models');
  const providersStr = rd.str('providers');
  const providers = providersStr ? providersStr.split(',').filter(Boolean) : [];
  const pricing = loadPricing();
  const hasLocalProvider = providers.some((p) => {
    const rates = pricing.providers?.[p.toLowerCase()];
    return rates !== undefined && isZeroRated(rates);
  });
  const connectorId = rd.str('connector_id') || DEFAULT_CONNECTOR_ID;
  const meta: SessionMeta = {
    id: rd.str('id'),
    projectId: cwd ? projectIdFromCwd(cwd) : '',
    projectDisplayName: cwd ? displayNameFromCwd(cwd) : '',
    title: rd.str('title'),
    startedAt: toIso(rd.req('started_at')),
    endedAt: toIso(rd.req('ended_at')),
    messageCount: rd.num('message_count'),
    toolCallCount: rd.num('tool_call_count'),
    totalTokens: rd.num('total_tokens'),
    totalCostUsd: rd.num('total_cost_usd'),
    models: modelsStr ? modelsStr.split(',').filter(Boolean) : [],
    providers,
    sizeBytes: rd.num('size_bytes'),
    hasSidechain: rd.bool('has_sidechain'),
    connectorId,
  };
  if (hasLocalProvider) meta.hasLocalProvider = true;
  if (hasPromptSizedUsage(connectorId) && rd.req('context_tokens') != null) {
    meta.contextTokens = rd.num('context_tokens');
    const window = contextWindowFor(rd.str('context_model'), pricing);
    if (window !== undefined) meta.contextWindow = window;
  }
  if (hasCompactionSignal(connectorId)) meta.compactionCount = rd.num('compaction_count');
  if (rd.bool('title_derived')) meta.titleDerived = true;
  const gitBranch = rd.str('git_branch');
  if (gitBranch) meta.gitBranch = gitBranch;
  const prUrl = rd.str('pr_url');
  if (prUrl) meta.prUrl = prUrl;
  if (hasSurfaceSignal(connectorId)) {
    const surface = rd.str('surface');
    if (surface) meta.surface = surface;
  }
  const machineId = rd.str('machine_id');
  if (machineId) {
    meta.machineId = machineId;
    const machineName = getKnownMachines().get(machineId)?.name;
    if (machineName) meta.machineName = machineName;
  }
  if (isKeptSession(meta.id)) meta.kept = true;
  return meta;
}
