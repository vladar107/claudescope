import { existsSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type {
  EditableSetting,
  ReadOnlySetting,
  SettingValue,
  SettingsResponse,
  SettingsUpdateRequest,
  SettingsUpdateResponse,
} from '@claudescope/shared';
import {
  CLAUDESCOPE_HOME,
  DUCKDB_PATH,
  FETCHED_PRICING_PATH,
  PORT,
  PRICING_PATH,
} from '../config.js';
import {
  SETTING_DEFS,
  SETTINGS_SCHEMA_VERSION,
  fileValueOf,
  resolveSetting,
  saveSettings,
  validateSettingsPatch,
  type SettingDef,
  type SettingKey,
} from '../settings.js';
import { rearmTimer, requestPass, runRemainingPasses } from '../indexer-lifecycle.js';
import { rearmSyncTimers } from '../sync/scheduler.js';
import { refreshSecurityChecks } from '../data/extensions/security/checks.js';
import { contractHome } from '../util/paths.js';

function displayValue(kind: SettingDef['kind'], v: SettingValue): SettingValue {
  return kind === 'path' && typeof v === 'string' ? contractHome(v) : v;
}

function buildSettingsResponse(): SettingsResponse {
  const editable: EditableSetting[] = SETTING_DEFS.map((def) => {
    const { value, source } = resolveSetting(def.key);
    const fileValue = fileValueOf(def.key);
    const row: EditableSetting = {
      key: def.key,
      label: def.label,
      group: def.group,
      type: def.kind,
      effective: displayValue(def.kind, value),
      source,
      defaultValue: displayValue(def.kind, def.defaultValue()),
      live: def.live,
    };
    if (def.envVar) row.envVar = def.envVar;
    if (fileValue !== undefined) row.fileValue = displayValue(def.kind, fileValue);
    if (def.connectorId) row.connectorId = def.connectorId;
    if (def.kind === 'path') row.exists = existsSync(value as string);
    return row;
  });

  const readOnlyDefs: { key: string; label: string; envVar?: string; value: string | number }[] = [
    { key: 'port', label: 'Port', envVar: 'PORT', value: PORT },
    {
      key: 'claudescopeHome',
      label: 'State directory',
      envVar: 'CLAUDESCOPE_HOME',
      value: contractHome(CLAUDESCOPE_HOME),
    },
    {
      key: 'duckdbPath',
      label: 'DuckDB index',
      envVar: 'DUCKDB_PATH',
      value: contractHome(DUCKDB_PATH),
    },
    {
      key: 'pricingPath',
      label: 'Pricing config',
      envVar: 'PRICING_PATH',
      value: contractHome(PRICING_PATH),
    },
    {
      key: 'fetchedPricingPath',
      label: 'Fetched pricing snapshot',
      envVar: 'FETCHED_PRICING_PATH',
      value: contractHome(FETCHED_PRICING_PATH),
    },
  ];
  const readOnly: ReadOnlySetting[] = readOnlyDefs.map((d) => ({
    ...d,
    source: d.envVar && process.env[d.envVar] != null ? 'env' : 'default',
  }));

  return { schemaVersion: SETTINGS_SCHEMA_VERSION, editable, readOnly };
}

export async function registerSettingsRoute(app: FastifyInstance): Promise<void> {
  app.get('/api/settings', async (): Promise<SettingsResponse> => buildSettingsResponse());

  app.put('/api/settings', async (req, reply): Promise<SettingsUpdateResponse | undefined> => {
    const set = (req.body as SettingsUpdateRequest | undefined)?.set;
    if (!set || typeof set !== 'object' || Array.isArray(set) || Object.keys(set).length === 0) {
      void reply.code(400).send({ error: 'body must be { set: { <key>: value | null } }' });
      return;
    }

    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(set)) {
      patch[key] = typeof value === 'string' ? value.trim() : value;
    }

    const { errors, warnings } = validateSettingsPatch(patch);
    if (Object.keys(errors).length > 0) {
      void reply.code(400).send({ error: 'invalid settings', fields: errors });
      return;
    }

    const before = new Map(SETTING_DEFS.map((d) => [d.key, resolveSetting(d.key).value]));
    saveSettings(patch as Partial<Record<SettingKey, SettingValue | null>>);

    const applied: SettingsUpdateResponse['applied'] = [];
    let sourcesChanged = false;
    let intervalChanged = false;
    let syncTimersChanged = false;
    let securityChanged = false;
    for (const key of Object.keys(patch)) {
      const def = SETTING_DEFS.find((d) => d.key === key);
      if (!def) continue;
      applied.push({ key, live: def.live });
      if (before.get(def.key) !== resolveSetting(def.key).value) {
        if (def.group === 'sources' || def.group === 'sync' || def.group === 'keep') sourcesChanged = true;
        if (def.key === 'reindexIntervalMs') intervalChanged = true;
        if (def.key === 'syncPushIntervalMs' || def.key === 'syncPullIntervalMs' || def.key === 'syncDownload') {
          syncTimersChanged = true;
        }
        if (def.key === 'securityChecks') securityChanged = true;
      }
    }

    if (securityChanged) {
      refreshSecurityChecks().catch(() => app.log.warn('security check refresh failed'));
    }

    if (intervalChanged) rearmTimer();
    if (syncTimersChanged) rearmSyncTimers();
    if (sourcesChanged) {
      requestPass().then(runRemainingPasses).catch((err) => app.log.warn({ err }, 'post-settings reindex failed'));
    }

    return { settings: buildSettingsResponse(), applied, warnings };
  });
}
