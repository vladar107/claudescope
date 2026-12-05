/**
 * Incremental indexer.
 *
 * Asks each registered {@link AgentConnector} to discover its transcript files,
 * then upserts a canonical, format-agnostic `events` row shape into DuckDB via
 * each connector's projection SQL (executed natively by `read_ndjson`). Files
 * whose (mtime, size) are unchanged versus the `files` table are skipped, so a
 * reindex only touches what changed.
 *
 * After loading, derived `sessions` rows are recomputed and the FTS index over
 * `events.text_content` is rebuilt — the latter debounced, see
 * {@link FTS_REBUILD_MIN_INTERVAL_MS}. Everything below the connector boundary
 * — the canonical schema, cost, derived tables, FTS — is agent-agnostic.
 *
 * STRICTLY READ-ONLY with respect to the source transcripts — files are only read.
 */

import { lstatSync, readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import type { IndexingProgress, PricingConfig, ReindexResponse } from '@claudescope/shared';
import { MIRROR_DIR } from '../config.js';
import { closeConnection, discardDbFiles, getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { connectors } from '../connectors/registry.js';
import { pruneNdjsonCaches } from '../connectors/ndjson-cache.js';
import type { AgentConnector, DiscoveredFile, SourceRoot } from '../connectors/types.js';
import { isMachineId, localMachine, readMirrorMachine, type MirrorMachine } from '../machine.js';
import { supportsSync } from './agent-capabilities.js';
import { loadPricing } from './pricing.js';
import { cleanFallbackTitleCandidate } from './title.js';
import { projectCwdSql } from './project-id.js';
import { electCanonicalEdits, refreshFileEdits } from './file-edits.js';
import { applyProjectLinks, projectLinkInputsStale, refreshRemoteHomes } from './project-links.js';

/** Tracks whether the initial index build has finished (server readiness). */
let ready = false;
/** Serializes concurrent reindex calls so they never run simultaneously. */
let inFlight: Promise<ReindexResponse> | null = null;
/** Live progress of the current pass (changed files loaded vs. total). Non-null
 *  only while a pass with work is running; surfaced on /api/health. */
let progress: IndexingProgress | null = null;
/** Monotonic counter bumped whenever a pass changed the derived tables. An
 *  incremental pass is transient (sub-second), so idle clients can't observe
 *  `progress` — they watch this on /api/health instead and refetch when it
 *  moves. Resets on daemon restart, so clients compare by inequality. */
let dataVersion = 0;

/** True from the moment a pass finds file changes until its finalize step
 *  (electCanonicalUsage → refreshFileEdits → electCanonicalEdits →
 *  rebuildSessions → the debounced rebuildFtsIndex) actually completes. Files
 *  bookkeeping (the `files`/`events` tables) advances per file *before*
 *  finalize runs, so a failed finalize must be remembered — otherwise the next
 *  pass would see no changed files, take the idle early-return, and leave
 *  `sessions`, `file_edits`, and the FTS index permanently stale versus
 *  `events`. */
let derivedDirty = false;
/** Sessions whose `file_edits` are owed a refresh, carried across a failed
 *  finalize so a later pass with no file changes still repairs them. */
let pendingEditSessions = new Set<string>();
/** True while `sessions` owes a regroup because a project-link input (a rule
 *  or a remote home) changed with no transcript changing. Cheaper than
 *  {@link derivedDirty}: a pass that owes only this rebuilds `sessions` and
 *  nothing else. Cleared only once a `sessions` rebuild has succeeded. */
let relinkOwed = false;
/** Set by {@link requestRelink}; the next pass to start turns it into
 *  {@link relinkOwed}. Consumed at the start of a pass, never set on
 *  `relinkOwed` directly: a pass already rebuilding `sessions` would clear
 *  that after the request without having seen the new rules. */
let relinkRequested = false;
/** Test seam: makes the NEXT finalize step throw once, so the recovery path
 *  above can be exercised without fabricating a broken table state. */
let failNextFinalize = false;
export function failNextFinalizeForTests(): void {
  failNextFinalize = true;
}

/** Files whose load failed, keyed by path with the (mtime, size) they failed
 *  at. A file still at that signature is retried only with exponential backoff
 *  (1 min doubling to 1 h): an oversized transcript (e.g. a DuckDB
 *  out-of-memory on a multi-hundred-MB file) otherwise holds the shared
 *  connection for seconds on every pass, while a transient failure still
 *  recovers without the file changing. A change retries immediately.
 *  In memory only — a restart retries once, which is acceptable. */
const failedLoads = new Map<
  string,
  {
    mtime: number;
    size: number;
    connectorId: string;
    machineId: string;
    attempts: number;
    retryAtMs: number;
  }
>();
const FAILED_LOAD_BASE_DELAY_MS = 60_000;
const FAILED_LOAD_MAX_DELAY_MS = 3_600_000;

/** Test seam: make every remembered failure due for retry now. */
export function expireFailedLoadBackoffForTests(): void {
  for (const meta of failedLoads.values()) meta.retryAtMs = 0;
}

/** Min interval between mid-first-build partial `sessions` rebuilds (ms).
 *  Env-overridable so tests can force a rebuild after every file. */
const PARTIAL_REBUILD_MS = Number(process.env.PARTIAL_REBUILD_MS ?? 3000);

/** Min interval between FTS rebuilds (ms). The rebuild re-indexes every row and
 *  must CHECKPOINT afterwards (see {@link rebuildFtsIndex}), and every route
 *  query stalls behind it on the shared connection — so with an active agent and
 *  a 15 s poll it is the dominant cost of a pass. Debounced with a trailing edge:
 *  within the window a pass records `meta.fts_stale` and moves on, and the next
 *  idle pass (or an explicit flush) rebuilds. `0` rebuilds on every pass; a
 *  non-finite or negative override falls back to the default. Ranked search may
 *  therefore lag by up to this much during continuous activity — literal
 *  (`LIKE`) search never does. */
const FTS_REBUILD_MIN_INTERVAL_MS = (() => {
  const raw = Number(process.env.FTS_REBUILD_MIN_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 60_000;
})();
/** When the FTS index was last rebuilt in THIS process (epoch ms; 0 = never). */
let lastFtsRebuildAt = 0;
/** Whether the FTS index is behind `events`. Persisted in `meta.fts_stale`, so a
 *  restart mid-session (`claudescope update`, the version-skew self-restart)
 *  cannot strand ranked search: an in-memory-only flag would be lost and the
 *  idle early-return would see no work until the next file change. `null` until
 *  the first pass of the process reads it back. */
let ftsStale: boolean | null = null;

export function isIndexReady(): boolean {
  return ready;
}

/** Whether a reindex pass is currently running (self-restart defers on it). */
export function isReindexInFlight(): boolean {
  return inFlight !== null;
}

/** True while an explicit discard-and-rebuild is running (see {@link rebuildIndex}). */
let rebuilding = false;
export function isRebuildInFlight(): boolean {
  return rebuilding;
}

/** Bookkeeping for the last completed pass (surfaced on the indexer status). */
let lastPass: ReindexResponse | null = null;
let lastPassAt: string | null = null;
export function getLastPass(): ReindexResponse | null {
  return lastPass;
}
export function getLastPassAt(): string | null {
  return lastPassAt;
}
function stampLastPass(res: ReindexResponse): ReindexResponse {
  lastPass = res;
  lastPassAt = new Date().toISOString();
  return res;
}

export function getIndexProgress(): IndexingProgress | null {
  return progress;
}

export function getDataVersion(): number {
  return dataVersion;
}

/** The four rate fields, in canonical → SQL-column order. */
const RATE_FIELDS = [
  ['input', 'input', 'input_tokens'],
  ['output', 'output', 'output_tokens'],
  ['cacheWrite', 'cache_write', 'cache_write_tokens'],
  ['cacheRead', 'cache_read', 'cache_read_tokens'],
] as const satisfies readonly (readonly [keyof PricingConfig['models'][string], string, string])[];

/** Each rate field's `pricing_rates` column for the exact-id `fast` block. */
const FAST_RATE_COLUMNS = {
  input: 'fast_input',
  output: 'fast_output',
  cacheWrite: 'fast_cache_write',
  cacheRead: 'fast_cache_read',
} as const satisfies Record<(typeof RATE_FIELDS)[number][0], string>;

/** Alias the per-file projection gets when joined against {@link pricing_rates}. */
const EVENTS_ALIAS = 'ev';

/** Alias the {@link pricing_rates} join table gets in the cost expression. */
const RATES_ALIAS = 'pr';

/** The model a row is priced as: its `pricing_model` override, else its own `model`. */
const PRICED_MODEL = `COALESCE(${EVENTS_ALIAS}.pricing_model, ${EVENTS_ALIAS}.model)`;

/**
 * Suffix for {@link loadFile}'s staging temp tables. Constant (not per-file):
 * only one pass runs at a time (see {@link inFlight}) and it loads files
 * sequentially, so `CREATE OR REPLACE` reuses the same staging tables instead of
 * leaking one set per indexed file. Temp tables are connection-scoped, so this
 * can never collide with a route's query.
 */
const STAGE_SUFFIX = 'load';

/**
 * (Re)create and populate the `pricing_rates` join table from the merged
 * pricing's exact-id model rates. At a few hundred rows this is cheap, so we
 * just recreate it once per reindex run (never per file). The cost expression
 * (see {@link buildCostExpr}) LEFT JOINs each event's `model` against this table
 * for the exact-id rate, falling back to family/default in SQL.
 *
 * `cache_write_1h` is nullable: a model with no explicit 1h rate joins to a row
 * with a NULL there, and {@link cacheWrite1hRateExpr} falls back to 2× that same
 * row's `input`.
 *
 * The `fast_*` columns are the model's optional {@link PricingConfig.models}
 * `fast` block, flattened the same way — NULL when the model has none. Fast
 * mode is EXACT-ID ONLY (never family/default/provider): a family's `fast`, if
 * set, is validated by `loadPricing` but never synced here or read by the cost
 * expression.
 */
async function syncPricingTable(conn: DuckDBConnection, pricing: PricingConfig): Promise<void> {
  await conn.run('DROP TABLE IF EXISTS pricing_rates');
  await conn.run(`
    CREATE TABLE pricing_rates (
      model               VARCHAR PRIMARY KEY,
      input               DOUBLE,
      output              DOUBLE,
      cache_write         DOUBLE,
      cache_read          DOUBLE,
      cache_write_1h      DOUBLE,
      fast_input          DOUBLE,
      fast_output         DOUBLE,
      fast_cache_write    DOUBLE,
      fast_cache_read     DOUBLE,
      fast_cache_write_1h DOUBLE
    )
  `);

  const rows = Object.entries(pricing.models);
  if (rows.length === 0) return;
  const values = rows
    .map(
      ([model, r]) =>
        `(${sqlString(model)}, ${r.input}, ${r.output}, ${r.cacheWrite}, ${r.cacheRead}, ${r.cacheWrite1h ?? 'NULL'}, ` +
        `${r.fast?.input ?? 'NULL'}, ${r.fast?.output ?? 'NULL'}, ${r.fast?.cacheWrite ?? 'NULL'}, ` +
        `${r.fast?.cacheRead ?? 'NULL'}, ${r.fast?.cacheWrite1h ?? 'NULL'})`,
    )
    .join(', ');
  await conn.run(`INSERT INTO pricing_rates VALUES ${values}`);
}

/**
 * Effective 1-hour cache-write rate for one already-resolved rate entry
 * (a model row, a family, the default, or a provider): its own `cacheWrite1h`
 * when set, else 2× its OWN `input` — never a different layer's. This mirrors
 * Anthropic's real pricing, where the 1h cache-write rate is always 2x input.
 */
function effective1hRate(rates: PricingConfig['models'][string]): number {
  return rates.cacheWrite1h ?? 2 * rates.input;
}

/**
 * Build the 1-hour cache-write rate expression: provider override → speed-aware
 * exact-id join → family substring CASE → default literal, same precedence as
 * {@link buildCostExpr}'s other rate fields. Each layer that lacks an explicit
 * `cacheWrite1h` falls back to 2× its own `input` (see {@link effective1hRate});
 * for the STANDARD exact-id join this is `COALESCE(pr.cache_write_1h, pr.input *
 * 2)`, which stays NULL (falling through to family/default) when no exact-id row
 * joined at all, since both columns are NULL together.
 *
 * Fast mode is exact-id only (never family/default): on a `speed = 'fast'` row
 * whose exact-id join has a `fast` block, `COALESCE(pr.fast_cache_write_1h,
 * pr.fast_input * 2)` wins; otherwise (no fast block on this model) the row
 * prices at the standard chain above, exactly as if it weren't fast at all.
 */
function cacheWrite1hRateExpr(pricing: PricingConfig): string {
  const familyCases: string[] = [];
  for (const [family, rates] of Object.entries(pricing.families ?? {})) {
    const pat = sqlString(`%${family.toLowerCase()}%`);
    familyCases.push(`WHEN lower(${PRICED_MODEL}) LIKE ${pat} THEN ${effective1hRate(rates)}`);
  }
  const familyExpr =
    familyCases.length > 0
      ? `CASE ${familyCases.join(' ')} ELSE ${effective1hRate(pricing.default)} END`
      : `${effective1hRate(pricing.default)}`;
  const standardExactExpr = `COALESCE(${RATES_ALIAS}.cache_write_1h, ${RATES_ALIAS}.input * 2)`;
  const standardModelExpr = `COALESCE(${standardExactExpr}, ${familyExpr})`;
  const fastExactExpr = `COALESCE(${RATES_ALIAS}.fast_cache_write_1h, ${RATES_ALIAS}.fast_input * 2)`;
  const speedAwareModelExpr = `CASE WHEN ${EVENTS_ALIAS}.speed = 'fast' THEN COALESCE(${fastExactExpr}, ${standardModelExpr}) ELSE ${standardModelExpr} END`;

  const providerCases: string[] = [];
  for (const [id, rates] of Object.entries(pricing.providers ?? {})) {
    const pat = sqlString(id.toLowerCase());
    providerCases.push(`WHEN lower(${EVENTS_ALIAS}.provider) = ${pat} THEN ${effective1hRate(rates)}`);
  }
  return providerCases.length > 0
    ? `CASE ${providerCases.join(' ')} ELSE ${speedAwareModelExpr} END`
    : speedAwareModelExpr;
}

/**
 * Build the per-event cost expression (USD). Costs are computed in SQL so the
 * value is persisted on each event row and analytics can simply SUM it. Rates
 * are USD per 1M tokens.
 *
 * Per rate field the value is `COALESCE(exact-id join rate, family substring
 * match, default literal)`: the exact id comes from the {@link pricing_rates}
 * join table (aliased {@link RATES_ALIAS}), the family match is a small CASE
 * over `pricing.families` (a handful of branches), and the default is a literal.
 * Both the join and the family match key off `COALESCE(pricing_model, model)` —
 * a row's optional per-row pricing override (currently only Codex's guardian
 * usage rows, priced at the parent thread's model) wins over its own `model`
 * when set. Operates on the canonical token columns, so it is agent-agnostic.
 *
 * `cache_write_tokens` (the total) is split at cost time between the 1-hour and
 * 5-minute cache-write rates using `cache_write_1h_tokens` (see
 * {@link cacheWrite1hRateExpr}); the 1h portion is clamped to the total so a
 * malformed/short split can never push the 5m portion negative.
 *
 * On a `speed = 'fast'` row, every field ALSO tries the exact-id join's `fast_*`
 * rate first (never a family/default one — fast mode is model-specific), falling
 * back to the exact same standard chain when the model has no `fast` block, so
 * fast usage on an un-fast-priced model just prices standard.
 *
 * The caller must LEFT JOIN the projection against `pricing_rates ${RATES_ALIAS}`
 * on `COALESCE(pricing_model, model)` (see {@link loadFile}).
 */
function buildCostExpr(pricing: PricingConfig): string {
  const rateExpr = (field: keyof PricingConfig['models'][string], column: string): string => {
    const cases: string[] = [];
    // Family substring matches (opus/sonnet/haiku/…), so any version or
    // date-suffixed id still resolves when no exact-id row joined.
    for (const [family, rates] of Object.entries(pricing.families ?? {})) {
      const pat = sqlString(`%${family.toLowerCase()}%`);
      cases.push(`WHEN lower(${PRICED_MODEL}) LIKE ${pat} THEN ${rates[field]}`);
    }
    const familyExpr =
      cases.length > 0 ? `CASE ${cases.join(' ')} ELSE ${pricing.default[field]} END` : `${pricing.default[field]}`;
    // Exact-id rate (join) wins; then family; then default.
    const standardModelExpr = `COALESCE(${RATES_ALIAS}.${column}, ${familyExpr})`;
    // Fast mode only ever overrides the exact-id layer (see FAST_RATE_COLUMNS);
    // absent on this model, a fast row falls through to the standard chain above.
    const fastColumn = field in FAST_RATE_COLUMNS ? FAST_RATE_COLUMNS[field as keyof typeof FAST_RATE_COLUMNS] : null;
    const modelExpr = fastColumn
      ? `CASE WHEN ${EVENTS_ALIAS}.speed = 'fast' THEN COALESCE(${RATES_ALIAS}.${fastColumn}, ${standardModelExpr}) ELSE ${standardModelExpr} END`
      : standardModelExpr;
    // A listed provider OVERRIDES the whole model chain (this is how local
    // runtimes are zero-rated). `lower(NULL) = 'x'` is NULL in DuckDB, so
    // NULL/unlisted providers fall through to the model chain via ELSE.
    const providerCases: string[] = [];
    for (const [id, rates] of Object.entries(pricing.providers ?? {})) {
      const pat = sqlString(id.toLowerCase());
      providerCases.push(`WHEN lower(${EVENTS_ALIAS}.provider) = ${pat} THEN ${rates[field]}`);
    }
    return providerCases.length > 0
      ? `CASE ${providerCases.join(' ')} ELSE ${modelExpr} END`
      : modelExpr;
  };

  // Cost is only attributable to assistant events (the ones carrying usage).
  // cacheWrite is handled separately below (split across the 1h/5m rates), so
  // it's excluded from this generic per-field loop.
  const terms = RATE_FIELDS.filter(([field]) => field !== 'cacheWrite').map(
    ([field, column, tokenCol]) => `COALESCE(${EVENTS_ALIAS}.${tokenCol}, 0) * ${rateExpr(field, column)}`,
  );

  const cacheWriteTotal = `COALESCE(${EVENTS_ALIAS}.cache_write_tokens, 0)`;
  const cacheWrite1hTokens = `LEAST(COALESCE(${EVENTS_ALIAS}.cache_write_1h_tokens, 0), ${cacheWriteTotal})`;
  terms.push(`(${cacheWriteTotal} - ${cacheWrite1hTokens}) * ${rateExpr('cacheWrite', 'cache_write')}`);
  terms.push(`${cacheWrite1hTokens} * ${cacheWrite1hRateExpr(pricing)}`);

  return `
    (
      ${terms.join(' +\n      ')}
    ) / 1000000.0`;
}

/** A discovered file stamped with the machine whose root it was found in. */
type MachineFile = DiscoveredFile & { machineId: string };

/** Key of one discovery unit: a connector's roots on one machine. */
function discoveryKey(connectorId: string, machineId: string): string {
  return `${connectorId}\u0000${machineId}`;
}

/** What one pass found under {@link MIRROR_DIR}. */
interface MirrorScan {
  /** Machines with a valid `machine.json`, whose roots are walked. */
  machines: MirrorMachine[];
  /** Present machine dirs with a missing or invalid `machine.json`: a failed
   *  discovery for every agent of that machine, never a deletion. */
  failedMachines: Set<string>;
  /** The mirror dir exists but could not be listed: every remote machine failed. */
  unreadable: boolean;
}

/** Mirror problems already logged, so a torn file warns once, not every pass. */
const warnedMirror = new Set<string>();
function warnMirrorOnce(key: string, message: string): void {
  if (warnedMirror.has(key)) return;
  warnedMirror.add(key);
  console.warn(`claudescope: ${message}`);
}

/**
 * List the mirror machines. Only an ABSENT machine dir means its sessions are
 * gone; a present one that cannot be trusted is preserved as failed. A dir
 * whose name is not a machine id was never indexed and is ignored, as is the
 * local machine's own id (never index this machine twice).
 */
function scanMirror(localId: string): MirrorScan {
  const scan: MirrorScan = { machines: [], failedMachines: new Set(), unreadable: false };
  let entries: Dirent[];
  try {
    entries = readdirSync(MIRROR_DIR, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      scan.unreadable = true;
      warnMirrorOnce('unreadable', `cannot list ${MIRROR_DIR}; preserving every mirror machine's sessions: ${String(err)}`);
    }
    return scan;
  }
  warnedMirror.delete('unreadable');
  for (const entry of entries) {
    if (!entry.isDirectory() || !isMachineId(entry.name) || entry.name === localId) continue;
    const machine = readMirrorMachine(join(MIRROR_DIR, entry.name), entry.name);
    if (machine) {
      warnedMirror.delete(entry.name);
      scan.machines.push(machine);
    } else {
      scan.failedMachines.add(entry.name);
      warnMirrorOnce(
        entry.name,
        `mirror machine ${entry.name} has no valid machine.json; preserving its indexed sessions`,
      );
    }
  }
  return scan;
}

/**
 * A synced connector's roots under one mirror machine, where present. Only a
 * root that does not exist is skipped (a symlink or non-directory counts as
 * absent: mirror input is untrusted); any other error throws, so the pair
 * counts as failed instead of reading as a deletion. The root is listed here
 * because connector walks swallow readdir errors and would return no files.
 */
function mirrorRoots(connector: AgentConnector, machineId: string): SourceRoot[] {
  return connector.roots().flatMap((root) => {
    const path = join(MIRROR_DIR, machineId, connector.id, root.name);
    try {
      if (!lstatSync(path).isDirectory()) return [];
      readdirSync(path);
      return [{ name: root.name, path }];
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return [];
      throw err;
    }
  });
}

type MachineRow = { id: string; name: string; is_local: boolean };

// `files.machine_id` by path, as last read or written through a connection.
// Converting that column on every idle pass measurably slowed it; only the first
// pass of a connection reads it, and `loadFile`/`deleteFileRows` keep the map
// current. A path missing from the map reads as no machine, which reloads it.
const fileMachines = new WeakMap<DuckDBConnection, Map<string, string>>();

// The `machines` rows as last read or written through a connection. An idle pass
// runs every few seconds, and a SELECT per pass measurably slowed it.
const machinesSnapshot = new WeakMap<DuckDBConnection, MachineRow[]>();

/** A machine's display name and whether it is this machine. */
export interface KnownMachine {
  name: string;
  isLocal: boolean;
}

// The machines by id, as the `machines` table holds them: seeded at boot, then
// replaced on every pass, idle ones included, so a rename shows within one pass.
// Session reads name a session's machine from this instead of joining
// `machines`, so the sessions routes and the Live snapshot need no extra SQL.
// Module-global because `rowToSessionMeta` is synchronous and has no connection.
let knownMachines: ReadonlyMap<string, KnownMachine> = new Map();

/** The machines the index knows, by id: `GET /api/machines` and every session's machine name. */
export function getKnownMachines(): ReadonlyMap<string, KnownMachine> {
  return knownMachines;
}

/** Whether the machines map holds any machine besides this one. */
function hasRemoteMachine(): boolean {
  for (const m of knownMachines.values()) if (!m.isLocal) return true;
  return false;
}

/** Test seam: forget the machines map, as a process restart does. */
export function resetKnownMachinesForTests(): void {
  knownMachines = new Map();
}

/** The `machines` rows of a connection: read once, then kept by {@link refreshMachines}. */
async function machineRows(conn: DuckDBConnection): Promise<MachineRow[]> {
  let current = machinesSnapshot.get(conn);
  if (!current) {
    current = (await queryRows(conn, 'SELECT id, name, is_local FROM machines')).map((r) => ({
      id: String(r.id),
      name: String(r.name ?? ''),
      is_local: Boolean(r.is_local),
    }));
    machinesSnapshot.set(conn, current);
  }
  return current;
}

/**
 * Fill the machines map from the `machines` table, so names are served before
 * the first pass ends. Called at boot; the first pass reuses the rows it read.
 */
export async function seedKnownMachines(): Promise<void> {
  const rows = await machineRows(await getConnection());
  knownMachines = new Map(rows.map((r) => [r.id, { name: r.name, isLocal: r.is_local }]));
}

/**
 * Bring the `machines` table in line with this pass: the local machine plus
 * every valid mirror machine, keeping the rows of machines whose discovery
 * failed. Writes only when something changed, so an idle pass stays
 * read-only. Returns whether it wrote.
 */
async function refreshMachines(
  conn: DuckDBConnection,
  local: { id: string; name: string },
  scan: MirrorScan,
): Promise<boolean> {
  const current = await machineRows(conn);
  const desired = new Map<string, KnownMachine>();
  for (const r of current) {
    if (r.id !== local.id && (scan.unreadable || scan.failedMachines.has(r.id))) {
      desired.set(r.id, { name: r.name || r.id, isLocal: false });
    }
  }
  desired.set(local.id, { name: local.name, isLocal: true });
  for (const m of scan.machines) desired.set(m.id, { name: m.name, isLocal: false });

  const unchanged =
    current.length === desired.size &&
    current.every((r) => {
      const d = desired.get(r.id);
      return d !== undefined && d.name === r.name && d.isLocal === r.is_local;
    });
  if (unchanged) {
    knownMachines = desired;
    return false;
  }

  await conn.run('DELETE FROM machines');
  const values = [...desired].map(
    ([id, d]) => `(${sqlString(id)}, ${sqlString(d.name)}, ${d.isLocal ? 'TRUE' : 'FALSE'})`,
  );
  await conn.run(`INSERT INTO machines (id, name, is_local) VALUES ${values.join(', ')}`);
  machinesSnapshot.set(
    conn,
    [...desired].map(([id, d]) => ({ id, name: d.name, is_local: d.isLocal })),
  );
  knownMachines = desired;
  return true;
}

/**
 * Delete every indexed row of a file that left its source. Aux deletes come
 * before the events delete: their subqueries read events to resolve the
 * file's session ids.
 */
async function deleteFileRows(conn: DuckDBConnection, path: string): Promise<void> {
  const p = sqlString(path);
  await conn.run(`DELETE FROM titles   WHERE session_id IN (SELECT DISTINCT session_id FROM events WHERE file_path = ${p})`);
  await conn.run(`DELETE FROM pr_links WHERE session_id IN (SELECT DISTINCT session_id FROM events WHERE file_path = ${p})`);
  await conn.run(`DELETE FROM events WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM compactions WHERE file_path = ${p}`);
  // The file's own record of sessions it lost to another machine's copy.
  await conn.run(`DELETE FROM shadowed_sessions WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM files WHERE path = ${p}`);
  fileMachines.get(conn)?.delete(path);
}

/**
 * Whether machine `a`'s copy of a session beats machine `b`'s: the local
 * machine first, then remote machines by id ascending.
 */
function machineOutranks(a: string, b: string, localId: string): boolean {
  if (a === b) return false;
  if (a === localId) return true;
  if (b === localId) return false;
  return a < b;
}

/** A `(file_path, session_id)` pair as a SQL VALUES row. */
const pairValue = (filePath: string, sessionId: string): string =>
  `(${sqlString(filePath)}, ${sqlString(sessionId)})`;

/** One load's outcome under one-copy-per-session (see {@link resolveShadowing}). */
interface Shadowing {
  /** Session ids of the staged rows that another machine's copy outranks. */
  lost: string[];
  /** Other machines' indexed files this load outranks, per session id. */
  beaten: Map<string, string[]>;
}

/**
 * Decide, per session id in the staged rows, which machine's copy is indexed.
 * The competitors are the indexed rows of the same session id in files of any
 * other machine (`events JOIN files`, since `events` has no machine column).
 * Files of the same machine never compete: a Claude Code subagent file or a
 * re-keyed Codex child rollout shares its parent's session id. NULL or empty
 * session ids are never shadowed.
 *
 * Staged aux rows count too: a file can carry a title or PR link for a session
 * with no event in it, and their replace-on-insert would overwrite the
 * winner's. Such a session can be lost but never beats another copy.
 */
async function resolveShadowing(
  conn: DuckDBConnection,
  staged: { events: string; aux: string[] },
  filePath: string,
  machineId: string,
  localId: string,
): Promise<Shadowing> {
  const stagedIds = [staged.events, ...staged.aux]
    .map((table) => `SELECT session_id FROM ${table}`)
    .join(' UNION ');
  const rows = await queryRows(
    conn,
    `
    SELECT DISTINCT e.session_id, e.file_path, f.machine_id,
      e.session_id IN (SELECT session_id FROM ${staged.events}) AS has_events
    FROM events e JOIN files f ON f.path = e.file_path
    WHERE e.file_path <> ${sqlString(filePath)}
      AND f.machine_id IS DISTINCT FROM ${sqlString(machineId)}
      AND e.session_id IN (
        SELECT session_id FROM (${stagedIds})
        WHERE session_id IS NOT NULL AND session_id <> ''
      )
    `,
  );
  const lost = new Set<string>();
  const beaten = new Map<string, string[]>();
  for (const r of rows) {
    const sessionId = String(r.session_id);
    if (machineOutranks(String(r.machine_id ?? ''), machineId, localId)) {
      lost.add(sessionId);
    } else if (r.has_events) {
      beaten.set(sessionId, [...(beaten.get(sessionId) ?? []), String(r.file_path)]);
    }
  }
  for (const sessionId of lost) beaten.delete(sessionId);
  return { lost: [...lost], beaten };
}

/**
 * Load (or reload) a single file's events into the `events` table via the
 * owning connector's projection. Existing rows for the file are deleted first so
 * re-indexing a changed file is a clean replace. The canonical column list and
 * the central cost expression are applied here; only the inner projection (and
 * the optional aux projections) are agent-specific.
 *
 * One copy per session wins (see {@link resolveShadowing}): a session another
 * machine's copy outranks is dropped from the staged rows and recorded in
 * `shadowed_sessions`; a session this file outranks has the other copy's rows
 * deleted and recorded there instead. `shadowCheck: false` skips the lookup
 * when no file of another machine can exist. Returns the session ids whose
 * indexed rows changed hands, for the `file_edits` refresh.
 */
async function loadFile(
  conn: DuckDBConnection,
  connector: AgentConnector,
  file: MachineFile,
  costExpr: string,
  localId: string,
  shadowCheck: boolean,
): Promise<string[]> {
  const path = sqlString(file.path);
  // Formats that can't be projected per-row normalize to a canonical NDJSON
  // first. Runs before anything is deleted, so a prepare failure is a no-op.
  await connector.prepare?.(file.path);

  // STAGE FIRST, THEN SWAP. The projection is materialized into temp tables
  // before a single existing row is touched, because every realistic failure
  // happens while projecting: an unreadable or unparseable source file and —
  // critically — a bad rate in the user-editable pricing.json, which is
  // string-interpolated into `costExpr` and so yields invalid SQL. Deleting
  // first meant such a failure destroyed the file's indexed rows while the
  // derived tables kept advertising them (one typo in pricing.json wiped a
  // session's events, then another session's on every subsequent pass).
  //
  // Deliberately NOT an explicit transaction: the indexer shares its DuckDB
  // connection with every HTTP route (see db/duckdb.ts), so a BEGIN here would
  // enclose concurrent route queries and abort them along with a failed load.
  // Staging is non-destructive without needing one.
  const stagedEvents = `stage_events_${STAGE_SUFFIX}`;
  const stagedTitles = `stage_titles_${STAGE_SUFFIX}`;
  const stagedPrLinks = `stage_pr_links_${STAGE_SUFFIX}`;
  const stagedCompactions = `stage_compactions_${STAGE_SUFFIX}`;

  // The cost expression references the projected token/model columns plus the
  // pricing_rates join (aliased `pr` — see buildCostExpr). LEFT JOIN on the
  // model column so events whose model has no exact-id row fall through to the
  // family/default CASE; the table is recreated each reindex (syncPricingTable).
  // This column order IS the `events` column order — the swap below relies on it.
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE ${stagedEvents} AS
    SELECT
      ev.file_path, ev.session_id, ev.uuid, ev.parent_uuid, ev.role, ev.type, ev.ts, ev.cwd, ev.git_branch,
      ev.model, ev.provider, ev.pricing_model, ev.input_tokens, ev.output_tokens, ev.cache_read_tokens,
      ev.cache_write_tokens, ev.cache_write_1h_tokens,
      ev.service_tier, ev.speed, ev.is_sidechain, ev.usage_only, ev.tool_use_count, ev.tool_names,
      ${costExpr} AS cost_usd,
      ev.text_content,
      ev.message_id, ev.forked_from_session_id, TRUE AS usage_canonical,
      ev.tool_error_count, ev.tool_error_text, ev.skill_names, ev.subagent_names, ev.entrypoint,
      hash(ev.file_path, ev.uuid) AS doc_id
    FROM (
      ${connector.eventsProjectionSql(file.path)}
    ) AS ev
    -- Guardian usage rows price at the PARENT thread's model (pricing_model),
    -- never their own unpriceable codex-auto-review id — see buildCostExpr.
    LEFT JOIN pricing_rates ${RATES_ALIAS} ON ${RATES_ALIAS}.model = ${PRICED_MODEL}
  `);

  // Aux projections read the same source file, so stage them too — otherwise a
  // malformed title record would fail after `events` had already been swapped.
  // The insert below is positional; the alias only names the session column
  // (Claude Code's projection calls it `sessionId`) for the shadow filter.
  const aux = connector.auxProjections(file.path);
  if (aux.titles) {
    await conn.run(`CREATE OR REPLACE TEMP TABLE ${stagedTitles} AS SELECT * FROM (${aux.titles}) AS t(session_id)`);
  }
  if (aux.prLinks) {
    await conn.run(`CREATE OR REPLACE TEMP TABLE ${stagedPrLinks} AS SELECT * FROM (${aux.prLinks}) AS p(session_id)`);
  }
  if (aux.compactions) {
    await conn.run(`CREATE OR REPLACE TEMP TABLE ${stagedCompactions} AS ${aux.compactions}`);
  }

  // Decided on the staged rows, before the swap writes anything: a losing copy
  // must never reach `titles`, which is session-keyed with replace semantics.
  const shadowing: Shadowing = shadowCheck
    ? await resolveShadowing(
        conn,
        {
          events: stagedEvents,
          aux: [...(aux.titles ? [stagedTitles] : []), ...(aux.prLinks ? [stagedPrLinks] : [])],
        },
        file.path,
        file.machineId,
        localId,
      )
    : { lost: [], beaten: new Map() };
  if (shadowing.lost.length > 0) {
    const ids = shadowing.lost.map(sqlString).join(', ');
    await conn.run(`DELETE FROM ${stagedEvents} WHERE session_id IN (${ids})`);
    if (aux.titles) await conn.run(`DELETE FROM ${stagedTitles} WHERE session_id IN (${ids})`);
    if (aux.prLinks) await conn.run(`DELETE FROM ${stagedPrLinks} WHERE session_id IN (${ids})`);
    if (aux.compactions) await conn.run(`DELETE FROM ${stagedCompactions} WHERE session_id IN (${ids})`);
  }
  const beatenPairs = [...shadowing.beaten].flatMap(([sessionId, paths]) =>
    paths.map((p) => pairValue(p, sessionId)),
  );

  // Swap. From here the statements are table-to-table copies — no source file,
  // no interpolated pricing, nothing left that can realistically fail.
  //
  // Delete stale aux rows before clearing events: if an ai-title or pr-link line
  // was removed from the transcript, the old row must not survive the reload and
  // get LEFT JOINed back into the rebuilt session. The subquery reads events
  // before they are deleted, so these must come first.
  await conn.run(`DELETE FROM titles   WHERE session_id IN (SELECT DISTINCT session_id FROM events WHERE file_path = ${path})`);
  await conn.run(`DELETE FROM pr_links WHERE session_id IN (SELECT DISTINCT session_id FROM events WHERE file_path = ${path})`);
  await conn.run(`DELETE FROM events WHERE file_path = ${path}`);
  // Compactions are keyed by FILE, not by session (unlike titles/pr_links): a
  // subagent transcript shares its parent's session id, so a session-keyed
  // delete here would drop the sibling file's rows on every reload.
  await conn.run(`DELETE FROM compactions WHERE file_path = ${path}`);
  // A reload re-decides every session of the file, so its old losses go.
  await conn.run(`DELETE FROM shadowed_sessions WHERE file_path = ${path}`);
  if (beatenPairs.length > 0) {
    // The beaten copy's session-keyed aux rows go too; this file writes its own
    // below. Its other files on the same machine lose with it: the lookup
    // returned every file of that machine holding the session.
    const won = [...shadowing.beaten.keys()].map(sqlString).join(', ');
    await conn.run(`DELETE FROM titles   WHERE session_id IN (${won})`);
    await conn.run(`DELETE FROM pr_links WHERE session_id IN (${won})`);
    const beaten = `(VALUES ${beatenPairs.join(', ')}) AS b(file_path, session_id)`;
    await conn.run(
      `DELETE FROM events USING ${beaten} WHERE events.file_path = b.file_path AND events.session_id = b.session_id`,
    );
    await conn.run(
      `DELETE FROM compactions USING ${beaten} WHERE compactions.file_path = b.file_path AND compactions.session_id = b.session_id`,
    );
    await conn.run(`
      INSERT INTO shadowed_sessions (file_path, session_id)
      SELECT b.file_path, b.session_id FROM ${beaten}
      WHERE NOT EXISTS (
        SELECT 1 FROM shadowed_sessions s WHERE s.file_path = b.file_path AND s.session_id = b.session_id
      )
    `);
    // `files.session_id` names only rows that remain (NULL once all are gone).
    const beatenPaths = [...new Set([...shadowing.beaten.values()].flat())].map(sqlString).join(', ');
    await conn.run(`
      UPDATE files SET session_id = (SELECT e.session_id FROM events e WHERE e.file_path = files.path LIMIT 1)
      WHERE path IN (${beatenPaths})
    `);
  }
  if (shadowing.lost.length > 0) {
    await conn.run(
      `INSERT INTO shadowed_sessions (file_path, session_id) VALUES ${shadowing.lost.map((s) => pairValue(file.path, s)).join(', ')}`,
    );
  }
  await conn.run(`INSERT INTO events SELECT * FROM ${stagedEvents}`);
  if (aux.titles) {
    await conn.run(`INSERT OR REPLACE INTO titles (session_id, title) SELECT * FROM ${stagedTitles}`);
  }
  if (aux.prLinks) {
    await conn.run(
      `INSERT OR REPLACE INTO pr_links (session_id, pr_number, pr_repository, pr_url) SELECT * FROM ${stagedPrLinks}`,
    );
  }
  if (aux.compactions) {
    await conn.run(`INSERT INTO compactions SELECT * FROM ${stagedCompactions}`);
  }
  return [...shadowing.lost, ...shadowing.beaten.keys()];
}

/**
 * After a file's rows are deleted, put back in line the copies it had beaten:
 * every file recorded in `shadowed_sessions` for a session no indexed row
 * holds any more gets `mtime_ms = -1`, so it reloads (and re-decides) as soon
 * as it is discovered — this pass, or a later one if its root failed
 * discovery now. Returns the paths marked.
 */
async function releaseShadowedCopies(conn: DuckDBConnection, sessionIds: string[]): Promise<string[]> {
  const ids = sessionIds.filter((s) => s.length > 0);
  if (ids.length === 0) return [];
  const rows = await queryRows(
    conn,
    `
    SELECT DISTINCT s.file_path FROM shadowed_sessions s
    WHERE s.session_id IN (${ids.map(sqlString).join(', ')})
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.session_id)
    `,
  );
  const paths = rows.map((r) => String(r.file_path));
  if (paths.length > 0) {
    await conn.run(`UPDATE files SET mtime_ms = -1 WHERE path IN (${paths.map(sqlString).join(', ')})`);
  }
  return paths;
}

/**
 * Mark exactly one `events` row per billed API call as the usage-canonical one,
 * so token/cost SUMs don't multiply-count a single API response.
 *
 * Why this is needed: Claude Code writes one row per content block, all sharing
 * the same `message.id` and repeating the FULL `usage` object; and forking a
 * session copies the whole history into a new file (sessionId rewritten, usage
 * preserved), with each copied row carrying a top-level `forkedFrom` marker.
 * Both inflate the per-event usage SUMs. Codex/Junie carry NULL message_id and
 * accumulate per-call deltas once in their normalizers, so they are unaffected.
 *
 * The election runs globally each reindex (a full recompute over `events`, cheap
 * at this scale) so it stays correct across files added, edited, or removed:
 *  - Rows with NULL message_id are ALWAYS canonical (synthetic rows have unique
 *    ids when present, so partitioning by message_id never collapses real calls).
 *  - Within a `message_id` partition, prefer the original over fork copies
 *    (exact attribution), then the final streaming row over partial ones (only
 *    `output_tokens` grows across a streamed group), then a deterministic
 *    file_path/uuid tiebreak for legacy forks that predate the `forkedFrom`
 *    marker. If the original file was deleted, a fork copy wins rank 1 and the
 *    cost gracefully re-attaches to the surviving fork session.
 */
async function electCanonicalUsage(conn: DuckDBConnection): Promise<void> {
  // Reset: NULL-id rows are always canonical; everything else starts non-canonical
  // and only the elected rank-1 row per partition is flipped back below.
  await conn.run(`UPDATE events SET usage_canonical = (message_id IS NULL)`);
  await conn.run(`
    UPDATE events SET usage_canonical = TRUE
    FROM (
      SELECT file_path, uuid, message_id,
             row_number() OVER (
               PARTITION BY message_id
               ORDER BY (forked_from_session_id IS NOT NULL) ASC,
                        output_tokens DESC,
                        file_path, uuid
             ) AS rn
      FROM events
      WHERE message_id IS NOT NULL
    ) w
    WHERE events.file_path = w.file_path
      AND events.uuid = w.uuid
      AND events.message_id = w.message_id
      AND w.rn = 1
  `);
}

/**
 * Recompute the derived `sessions` table from `events`, `titles`, `pr_links`,
 * and `compactions`. Cheap full recompute (no per-file partial maintenance
 * needed at this scale). `project_cwd` is the modal (most frequent) cwd of the
 * session's events — robust to subdirectory cwds appearing mid-session — voted
 * after folding Claude Code worktrees into their repo, so a session (or its
 * `isolation: "worktree"` subagents) working in `<repo>/.claude/worktrees/<x>`
 * groups under `<repo>`. `cwd` is the raw directory the session started in,
 * which is where its agent resumes it from.
 */
async function rebuildSessions(conn: DuckDBConnection, localMachineId: string): Promise<void> {
  await conn.run('DELETE FROM sessions');
  await conn.run(`
    INSERT INTO sessions
    WITH file_size AS (
      SELECT session_id, sum(size_bytes) AS size_bytes
      FROM files WHERE session_id IS NOT NULL GROUP BY session_id
    ),
    session_connector AS (
      SELECT session_id, any_value(connector_id) AS connector_id
      FROM files WHERE session_id IS NOT NULL GROUP BY session_id
    ),
    session_machine AS (
      -- Through events, not files.session_id: that column names one session
      -- per file, so a session that is never a file's first row has no file
      -- there. Deterministic when a session spans machines: the local machine
      -- first, then the lowest id.
      SELECT e.session_id,
             arg_min(f.machine_id, (f.machine_id IS DISTINCT FROM ${sqlString(localMachineId)}, f.machine_id)) AS machine_id
      FROM (SELECT DISTINCT session_id, file_path FROM events) e
      JOIN files f ON f.path = e.file_path
      GROUP BY e.session_id
    ),
    modal_cwd AS (
      -- Votes over ALL rows, subagents included: a main-thread-only vote was
      -- measured to move root sessions into subdirectory projects.
      SELECT session_id, cwd FROM (
        SELECT session_id, cwd,
               -- The trailing cwd is the tie-break, not decoration: on a count
               -- tie DuckDB is free to order either way, and it does — a tied
               -- session was observed flipping between projects across
               -- evaluations of the SAME data, moving it (and its cost) between
               -- projects from one pass to the next.
               row_number() OVER (PARTITION BY session_id ORDER BY count(*) DESC, cwd) AS rn
        FROM (
          SELECT session_id, ${projectCwdSql('cwd')} AS cwd FROM events WHERE cwd IS NOT NULL
        ) GROUP BY session_id, cwd
      ) WHERE rn = 1
    ),
    start_cwd AS (
      -- Claude Code files a transcript under the slug of the directory it
      -- started in, so resume must run there, not in the folded/modal cwd.
      -- Main-thread rows first; any row only when the main thread has none.
      -- An aggregate, not a window sort: the tuple compares field by field
      -- (false < true); ts IS NULL puts NULL-ts rows last explicitly, and two
      -- NULL ts compare equal, so uuid still breaks the tie.
      SELECT session_id, arg_min(cwd, (is_sidechain, ts IS NULL, ts, uuid)) AS cwd
      FROM events WHERE cwd IS NOT NULL
      GROUP BY session_id
    ),
    last_turn AS (
      -- Context at the session's last main-thread turn: the prompt size
      -- (input + cache read + cache write) of the newest assistant row that
      -- carries one, and that row's model. Deliberately NOT filtered by
      -- usage_canonical — context is the size of ONE prompt, not a sum, and the
      -- per-content-block rows of a single call all repeat the same usage, so
      -- the uuid tie-break below picks an identical value either way. (The
      -- tie-break is lexicographic; it only has to be deterministic, because a
      -- ts tie between DIFFERENT calls needs a connector with no real clock,
      -- and those have no prompt-sized usage to read a context from anyway.)
      SELECT session_id, context_tokens, context_model FROM (
        SELECT session_id,
               input_tokens + cache_read_tokens + cache_write_tokens AS context_tokens,
               model AS context_model,
               row_number() OVER (
                 PARTITION BY session_id ORDER BY ts DESC NULLS LAST, uuid DESC
               ) AS rn
        FROM events
        WHERE type = 'assistant' AND NOT is_sidechain
          AND input_tokens + cache_read_tokens + cache_write_tokens > 0
      ) WHERE rn = 1
    ),
    compaction_counts AS (
      -- Main thread only: a subagent compacting is visible in its own thread,
      -- but counting it would inflate the session's number confusingly.
      SELECT session_id, count(*) AS compaction_count
      FROM compactions WHERE NOT is_sidechain GROUP BY session_id
    ),
    session_surface AS (
      -- The surface the session STARTED from, so a session resumed in another
      -- client stays in one filter bucket; ties break on the value. Main-thread
      -- rows only, and never a fork copy: it repeats the origin's entrypoint at
      -- the origin's timestamps, so a CLI session forked in the desktop app
      -- would otherwise read as started from cli. Same aggregate shape as
      -- start_cwd.
      SELECT session_id, arg_min(entrypoint, (ts IS NULL, ts, entrypoint)) AS surface
      FROM events
      WHERE entrypoint IS NOT NULL AND NOT is_sidechain AND forked_from_session_id IS NULL
      GROUP BY session_id
    ),
    agg AS (
      SELECT
        session_id,
        min(ts) AS started_at,
        max(ts) AS ended_at,
        -- usage_only rows (Codex guardian reviews) are accounting, not a turn a
        -- reader would see.
        count(*) FILTER (WHERE NOT usage_only) AS message_count,
        -- Per-row count: fork copies excluded, the usage election NOT applied
        -- (it would drop the tool_use rows of every split message). See THE RULE
        -- in data/analytics-metrics.ts.
        COALESCE(sum(tool_use_count) FILTER (WHERE forked_from_session_id IS NULL), 0) AS tool_call_count,
        -- Usage/cost SUMs filter on usage_canonical so a single billed API call
        -- (written as many content-block rows, or copied by a fork) is counted
        -- once; COALESCE guards a session whose every usage row is non-canonical.
        COALESCE(sum(input_tokens) FILTER (WHERE usage_canonical), 0) AS input_tokens,
        COALESCE(sum(output_tokens) FILTER (WHERE usage_canonical), 0) AS output_tokens,
        COALESCE(sum(cache_read_tokens) FILTER (WHERE usage_canonical), 0) AS cache_read_tokens,
        COALESCE(sum(cache_write_tokens) FILTER (WHERE usage_canonical), 0) AS cache_write_tokens,
        COALESCE(sum(cost_usd) FILTER (WHERE usage_canonical), 0) AS total_cost_usd,
        -- A usage_only sidechain row must not flip the "N subagents" chip on
        -- with nothing for it to point at.
        bool_or(is_sidechain AND NOT usage_only) AS has_sidechain,
        list_distinct(list(model) FILTER (WHERE model IS NOT NULL)) AS model_list,
        list_distinct(list(provider) FILTER (WHERE provider IS NOT NULL)) AS provider_list
      FROM events GROUP BY session_id
    )
    SELECT
      a.session_id AS id,
      mc.cwd AS project_cwd,
      -- Real stored ai-title only; the cleaned first-message fallback (and the
      -- title_derived flag) is applied by applyFallbackTitles below.
      COALESCE(NULLIF(t.title, ''), '') AS title,
      FALSE AS title_derived,
      a.started_at,
      a.ended_at,
      a.message_count,
      a.tool_call_count,
      a.input_tokens + a.output_tokens + a.cache_read_tokens + a.cache_write_tokens AS total_tokens,
      a.total_cost_usd,
      a.input_tokens,
      a.output_tokens,
      a.cache_read_tokens,
      a.cache_write_tokens,
      array_to_string(a.model_list, ',') AS models,
      array_to_string(a.provider_list, ',') AS providers,
      NULL AS git_branch,
      p.pr_url,
      COALESCE(fs.size_bytes, 0) AS size_bytes,
      a.has_sidechain,
      sc.connector_id,
      lt.context_tokens,
      lt.context_model,
      COALESCE(cc.compaction_count, 0) AS compaction_count,
      stc.cwd,
      ss.surface,
      sm.machine_id
    FROM agg a
    LEFT JOIN modal_cwd mc ON mc.session_id = a.session_id
    LEFT JOIN start_cwd stc ON stc.session_id = a.session_id
    LEFT JOIN titles t ON t.session_id = a.session_id
    LEFT JOIN pr_links p ON p.session_id = a.session_id
    LEFT JOIN file_size fs ON fs.session_id = a.session_id
    LEFT JOIN session_connector sc ON sc.session_id = a.session_id
    LEFT JOIN last_turn lt ON lt.session_id = a.session_id
    LEFT JOIN compaction_counts cc ON cc.session_id = a.session_id
    LEFT JOIN session_surface ss ON ss.session_id = a.session_id
    LEFT JOIN session_machine sm ON sm.session_id = a.session_id
  `);

  // git_branch: most recent non-null branch seen for the session.
  await conn.run(`
    UPDATE sessions s SET git_branch = (
      SELECT git_branch FROM events e
      WHERE e.session_id = s.id AND e.git_branch IS NOT NULL
      ORDER BY ts DESC NULLS LAST LIMIT 1
    )
  `);

  await applyFallbackTitles(conn);
  await applyProjectLinks(conn, localMachineId, hasRemoteMachine());
}

/**
 * The title-candidate expression over the `user_text` CTE: each connector that
 * cleans its own first message gets a branch keyed by its registry id, everyone
 * else the raw text. Built from the registry, so no agent is named here.
 */
function candidateExpression(): string {
  const branches = connectors
    .filter((c) => c.fallbackTitleCandidateSql)
    .map(
      (c) =>
        `WHEN connector_id = ${sqlString(c.id)} THEN ${c.fallbackTitleCandidateSql!('source', 'text_content')}`,
    );
  if (branches.length === 0) return 'text_content';
  return `CASE ${branches.join(' ')} ELSE text_content END`;
}

/**
 * Fill in fallback titles for sessions with no real stored title, by cleaning
 * the first genuine user message (see {@link cleanFallbackTitleCandidate}).
 * Runs after the derived `sessions` rebuild, so it only touches rows whose
 * `title` came back empty.
 *
 * Some agents record an injected bootstrap (instructions, environment context)
 * with a user role, so their first user message is not the prompt. Stripping it
 * is the connector's business, not the indexer's: each contributes its own
 * candidate expression via {@link AgentConnector.fallbackTitleCandidateSql}, and
 * connectors without one use the raw text (see {@link candidateExpression}).
 *
 * Candidates are considered in small per-session batches. The shared TS
 * eligibility rule can therefore reject a complete harness turn (such as a
 * `/clear`) and continue to the next user message without loading every turn
 * into memory. Candidate text is capped to a few KB only AFTER the connector's
 * cleanup, then cleaned and written with `title_derived = TRUE`.
 */
async function applyFallbackTitles(conn: DuckDBConnection): Promise<void> {
  const updates: string[] = [];
  const CANDIDATE_BATCH_SIZE = 8;
  const candidateSql = candidateExpression();
  let firstRank = 1;
  let pendingSessionIds: string[] | null = null;

  while (true) {
    const sessionFilter = pendingSessionIds
      ? `AND e.session_id IN (${pendingSessionIds.map(sqlString).join(', ')})`
      : '';
    const lastRank = firstRank + CANDIDATE_BATCH_SIZE - 1;
    const rows = await queryRows(
      conn,
      `
      WITH user_text AS (
        SELECT
          e.session_id,
          e.text_content,
          ltrim(e.text_content) AS source,
          e.ts,
          e.uuid,
          s.connector_id
        FROM events e
        JOIN sessions s ON s.id = e.session_id AND COALESCE(s.title, '') = ''
        WHERE e.role = 'user'
          AND e.text_content IS NOT NULL
          AND length(trim(e.text_content)) > 0
          ${sessionFilter}
      ), candidates AS (
        SELECT
          session_id,
          ts,
          uuid,
          ${candidateSql} AS raw
        FROM user_text
      ), ranked AS (
        SELECT
          session_id,
          left(raw, 4096) AS raw,
          row_number() OVER (
            PARTITION BY session_id ORDER BY ts ASC NULLS LAST, uuid
          ) AS candidate_rank
        FROM candidates
        WHERE length(trim(raw)) > 0
      )
      SELECT session_id, raw
      FROM ranked
      WHERE candidate_rank BETWEEN ${firstRank} AND ${lastRank}
      ORDER BY session_id, candidate_rank
      `,
    );
    if (rows.length === 0) break;

    const candidateCounts = new Map<string, number>();
    const resolvedSessionIds = new Set<string>();
    for (const r of rows) {
      const sessionId = String(r.session_id);
      candidateCounts.set(sessionId, (candidateCounts.get(sessionId) ?? 0) + 1);
      if (resolvedSessionIds.has(sessionId)) continue;

      const title = cleanFallbackTitleCandidate(r.raw != null ? String(r.raw) : null);
      if (title.length === 0) continue;
      updates.push(`(${sqlString(sessionId)}, ${sqlString(title)})`);
      resolvedSessionIds.add(sessionId);
    }

    pendingSessionIds = [...candidateCounts]
      .filter(
        ([sessionId, count]) =>
          !resolvedSessionIds.has(sessionId) && count === CANDIDATE_BATCH_SIZE,
      )
      .map(([sessionId]) => sessionId);
    if (pendingSessionIds.length === 0) break;
    firstRank += CANDIDATE_BATCH_SIZE;
  }
  if (updates.length === 0) return;

  // One UPDATE per chunk instead of one per session — this reruns on every
  // rebuild, so a per-row loop is N round-trips for what is a single join.
  const CHUNK = 1000;
  for (let i = 0; i < updates.length; i += CHUNK) {
    await conn.run(`
      UPDATE sessions SET title = v.title, title_derived = TRUE
      FROM (VALUES ${updates.slice(i, i + CHUNK).join(', ')}) AS v(id, title)
      WHERE sessions.id = v.id
    `);
  }
}

/**
 * (Re)build the BM25 full-text index over event text, and clear the staleness
 * debt the debounce may have recorded. On a throw the flag is left as it is —
 * still set if a skipped pass had recorded it — so a later pass retries.
 */
async function rebuildFtsIndex(conn: DuckDBConnection): Promise<void> {
  // Keyed by `doc_id`, not `uuid`: the generated match_bm25 macro looks a
  // document up with a scalar subquery on that column, so it must be unique per
  // row — a fork/resume copy repeats every uuid (see schema.ts).
  //
  // DuckDB's default ignore expression drops every non-letter, which makes
  // versions, issue numbers, and other identifiers impossible to find. Keep
  // digits as terms while punctuation remains a token boundary.
  await conn.run(`
    PRAGMA create_fts_index(
      'events', 'doc_id', 'text_content', ignore='[^a-z0-9]+', overwrite=1
    )
  `);
  // Cleared before the CHECKPOINT below, so the flag and the index it describes
  // land in the main DB file together.
  await conn.run(`DELETE FROM meta WHERE key = 'fts_stale'`);
  // Force a CHECKPOINT so the FTS index DDL is merged into the main DB file
  // instead of lingering in the WAL. DuckDB cannot replay the FTS schema's
  // DROP/CREATE from a WAL on the next open (the `fts_main_events`.`terms`
  // dependency fails), so an unflushed WAL would corrupt the file if the
  // process is killed. Checkpointing keeps reopen clean.
  await conn.run('CHECKPOINT');
  ftsStale = false;
  lastFtsRebuildAt = Date.now();
}

/**
 * Run an incremental index pass. Only files whose (mtime, size) differ from the
 * recorded `files` row are (re)loaded. Returns the number of files (re)indexed
 * and the elapsed wall-clock time.
 *
 * `flushFts` bypasses the FTS debounce — a user-initiated reindex expects fresh
 * ranked search. A flush arriving while a pass is already running waits for it
 * and then runs its own pass (idle by then, so it costs the FTS rebuild alone),
 * because joining a pass that may have skipped its rebuild would resolve with
 * the index still stale. Plain calls keep coalescing onto the in-flight pass.
 */
export async function reindex(opts?: { flushFts?: boolean }): Promise<ReindexResponse> {
  if (inFlight) {
    if (opts?.flushFts) return inFlight.then(() => reindex(opts), () => reindex(opts));
    return inFlight;
  }
  const pass = doReindex(opts).then(stampLastPass);
  inFlight = pass;
  try {
    return await pass;
  } finally {
    // Only clear our own slot: rebuildIndex may have replaced it while this
    // pass was still draining, and clobbering that would let a new pass run
    // concurrently with the rebuild.
    if (inFlight === pass) inFlight = null;
  }
}

/**
 * Regroup projects after a project-link rule changed: owe a `sessions`
 * rebuild (which re-applies the links) and resolve once a pass that started
 * after this call has completed. A pass already running may have read the old
 * rules, so it is waited out and another runs. Rejects when that pass fails;
 * the owed rebuild stays latched for the next one.
 */
export async function requestRelink(): Promise<void> {
  relinkRequested = true;
  const stale = inFlight;
  for (;;) {
    const current = inFlight;
    if (current === null) {
      await reindex();
      return;
    }
    if (current !== stale) {
      await current;
      return;
    }
    await current.catch(() => {});
  }
}

/**
 * Discard the DuckDB file and rebuild the index from scratch (the danger-zone
 * "Rebuild index" action). Runs through the same {@link inFlight} slot as
 * {@link reindex}, so a poller tick during the rebuild coalesces onto it
 * instead of racing the closed connection. Also re-prices all history at the
 * current pricing, since every event is re-stamped at load time.
 */
export async function rebuildIndex(): Promise<ReindexResponse> {
  // Already rebuilding → join the in-flight rebuild.
  if (rebuilding && inFlight) return inFlight;
  const prior = inFlight;
  // Set synchronously — before the prior pass drains — so a second rebuild
  // request during the drain window 409s instead of queueing a redundant
  // second discard-and-rebuild.
  rebuilding = true;
  const run = (async (): Promise<ReindexResponse> => {
    // Let any in-flight pass drain first — passes are uninterruptible and we
    // must not close the connection underneath one.
    if (prior) await prior.catch(() => {});
    ready = false; // health flips to "building"; the web building UX takes over
    try {
      await closeConnection();
      discardDbFiles();
      await getConnection();
      // The discarded file took the FTS index and the persisted flag with it, so
      // the rebuild's own pass must create the index rather than debounce it.
      ftsStale = false;
      lastFtsRebuildAt = 0;
      failedLoads.clear();
      // Empty `files` table ⇒ doReindex reloads everything from the sources.
      return stampLastPass(await doReindex());
    } finally {
      rebuilding = false;
    }
  })();
  inFlight = run;
  try {
    return await run;
  } finally {
    if (inFlight === run) inFlight = null;
  }
}

async function doReindex(opts?: { flushFts?: boolean }): Promise<ReindexResponse> {
  const start = Date.now();
  if (relinkRequested) {
    relinkRequested = false;
    relinkOwed = true;
  }
  const conn = await getConnection();
  const flushFts = opts?.flushFts === true;
  // Read the persisted staleness flag once per process, before anything can
  // take the idle early-return on it (see {@link ftsStale}).
  if (ftsStale === null) {
    const staleRows = await queryRows(conn, `SELECT value FROM meta WHERE key = 'fts_stale'`);
    ftsStale = staleRows.length > 0 && String(staleRows[0]?.value ?? '') === '1';
  }
  const pricing = loadPricing();
  const costExpr = buildCostExpr(pricing);
  // The pricing join table is only read by loadFile (its exact-id LEFT JOIN), so
  // build it lazily on the first file load. A no-op reindex — the common 15s
  // auto-poll case — then never pays the DROP/CREATE/INSERT, which matters now
  // that the shipped pricing carries the full OpenAI model lineup.
  let pricingSynced = false;
  const ensurePricingTable = async (): Promise<void> => {
    if (pricingSynced) return;
    await syncPricingTable(conn, pricing);
    pricingSynced = true;
  };

  // Discovery fails per (connector, machine): when any root of the pair throws
  // (a transient opencode SQLite error, an unreadable mirror tree), the pair's
  // indexed files are excluded from the prune below, since their absence is
  // transient, while every other pair still prunes normally.
  const local = localMachine();
  const mirror = scanMirror(local.id);
  // Keyed by path: a source dir pointed inside the mirror yields the same file
  // under two machines, and the local copy wins (otherwise the file would be
  // retagged, and reloaded, every pass).
  const discoveredByPath = new Map<string, { file: MachineFile; connector: AgentConnector }>();
  const failedDiscovery = new Set<string>();
  const discoverMachine = (
    connector: AgentConnector,
    machineId: string,
    roots: () => SourceRoot[],
  ): void => {
    try {
      const files: MachineFile[] = [];
      for (const root of roots()) {
        for (const file of connector.discover(root)) files.push({ ...file, machineId });
      }
      for (const file of files) {
        if (machineId !== local.id && discoveredByPath.has(file.path)) continue;
        discoveredByPath.set(file.path, { file, connector });
      }
    } catch (err) {
      failedDiscovery.add(discoveryKey(connector.id, machineId));
      const where = machineId === local.id ? '' : ` (mirror machine ${machineId})`;
      console.warn(
        `claudescope: ${connector.id} discovery failed${where}; preserving its indexed sessions this pass:`,
        err,
      );
    }
  };
  for (const connector of connectors) {
    discoverMachine(connector, local.id, () => connector.roots());
    if (!supportsSync(connector.id)) continue;
    for (const machine of mirror.machines) {
      discoverMachine(connector, machine.id, () => mirrorRoots(connector, machine.id));
    }
  }
  const discovered = [...discoveredByPath.values()];

  const scannedMachines = new Set(mirror.machines.map((m) => m.id));
  /** Whether a file indexed from this (connector, machine) must survive the pass unseen. */
  const preserved = (connectorId: string | null, machineId: string | null): boolean => {
    if (machineId !== null && machineId !== local.id) {
      if (mirror.unreadable || mirror.failedMachines.has(machineId)) return true;
    }
    // A machine id that is no mirror machine is this machine's, possibly under
    // an id from before the local identity was re-created.
    const owner = machineId !== null && scannedMachines.has(machineId) ? machineId : local.id;
    return connectorId !== null && failedDiscovery.has(discoveryKey(connectorId, owner));
  };

  // Build a lookup of already-indexed (path -> mtime,size,connector,machine).
  const knownMachines = fileMachines.get(conn);
  const existingRows = await queryRows(
    conn,
    knownMachines
      ? 'SELECT path, mtime_ms, size_bytes, connector_id FROM files'
      : 'SELECT path, mtime_ms, size_bytes, connector_id, machine_id FROM files',
  );
  const machineOfFile = knownMachines ?? new Map<string, string>();
  if (!knownMachines) {
    for (const r of existingRows) {
      if (r.machine_id != null) machineOfFile.set(String(r.path), String(r.machine_id));
    }
    fileMachines.set(conn, machineOfFile);
  }
  const existing = new Map<
    string,
    { mtime: number; size: number; connectorId: string | null; machineId: string | null }
  >();
  for (const r of existingRows) {
    existing.set(String(r.path), {
      mtime: Number(r.mtime_ms),
      size: Number(r.size_bytes),
      connectorId: r.connector_id != null ? String(r.connector_id) : null,
      machineId: machineOfFile.get(String(r.path)) ?? null,
    });
  }
  // Sessions can only be shadowed once files of two machines meet; a
  // single-machine index skips the per-load lookup.
  const multiMachine =
    discovered.some(({ file }) => file.machineId !== local.id) ||
    [...existing.values()].some((m) => m.machineId !== local.id);

  // Drop normalize-cache entries whose source file is gone: they hold the
  // transcript verbatim. A file of a failed (connector, machine) is kept like its
  // indexed rows, per file, so one torn mirror machine cannot pin a deleted local
  // session's plaintext. Runs every pass (cheap), which also clears orphans
  // left by older versions.
  const liveByAgent = new Map<string, string[]>(connectors.map((c) => [c.id, []]));
  for (const { file, connector } of discovered) liveByAgent.get(connector.id)!.push(file.path);
  for (const [path, meta] of existing) {
    if (meta.connectorId !== null && preserved(meta.connectorId, meta.machineId)) {
      liveByAgent.get(meta.connectorId)?.push(path);
    }
  }
  const prunedCacheFiles = pruneNdjsonCaches(liveByAgent);
  if (prunedCacheFiles > 0) {
    console.warn(`claudescope: pruned ${prunedCacheFiles} stale normalize-cache file(s)`);
  }

  const machinesChanged = await refreshMachines(conn, local, mirror);
  if (machinesChanged) dataVersion += 1;
  // A changed home can link or unlink projects with no file changing.
  const homesChanged = await refreshRemoteHomes(
    conn,
    mirror.machines,
    (id) => mirror.unreadable || mirror.failedMachines.has(id),
  );
  // Inputs that changed in an earlier process (a rule saved, or a home
  // persisted, before a stop cut off the regroup) are caught by a digest.
  if (homesChanged || (await projectLinkInputsStale(conn, hasRemoteMachine()))) relinkOwed = true;

  const discoveredPaths = new Set(discovered.map((d) => d.file.path));

  // Sessions touched by this pass (files loaded, reloaded, or removed) — the
  // unit `file_edits` extraction is refreshed by (see data/file-edits.ts).
  const editSessions = new Set<string>();

  // Drop files that no longer exist on disk (and their events) — but skip files
  // whose (connector, machine) discovery failed this pass (transient, not gone).
  let removed = 0;
  for (const [path, meta] of existing) {
    if (!discoveredPaths.has(path) && !preserved(meta.connectorId, meta.machineId)) {
      // A removed file's session must re-extract (or drop) its file_edits rows;
      // resolve the ids while the events still exist.
      const gone = await queryRows(
        conn,
        `SELECT DISTINCT session_id FROM events WHERE file_path = ${sqlString(path)}`,
      );
      for (const r of gone) editSessions.add(String(r.session_id ?? ''));
      await deleteFileRows(conn, path);
      // Copies this file had beaten reload in its place. Mirrored into the
      // snapshot so the `changed` filter below sees them this pass.
      const released = await releaseShadowedCopies(
        conn,
        gone.map((r) => String(r.session_id ?? '')),
      );
      for (const p of released) {
        const prev = existing.get(p);
        if (prev) prev.mtime = -1;
      }
      removed += 1;
    }
  }

  // Precompute the changed set so progress reports a stable total up front.
  for (const [path, meta] of failedLoads) {
    if (!discoveredPaths.has(path) && !preserved(meta.connectorId, meta.machineId)) failedLoads.delete(path);
  }
  const changed = discovered.filter(({ file }) => {
    const knownFailure = failedLoads.get(file.path);
    if (
      knownFailure &&
      knownFailure.mtime === file.mtimeMs &&
      knownFailure.size === file.size &&
      Date.now() < knownFailure.retryAtMs
    ) {
      return false;
    }
    const prev = existing.get(file.path);
    // A machine change (the local identity was re-created) retags the file.
    return !(
      prev &&
      prev.mtime === file.mtimeMs &&
      prev.size === file.size &&
      prev.machineId === file.machineId
    );
  });

  // Latch as soon as we know this pass has work: `files`/`events` start
  // advancing per file below, ahead of finalize (see {@link derivedDirty}).
  if (changed.length > 0 || removed > 0) derivedDirty = true;

  let reindexed = 0;
  // Files this pass could not load. Reported on ReindexResponse so a pass that
  // failed on everything is distinguishable from an idle one — otherwise both
  // read as {reindexed: 0} and ingestion can stop permanently while /api/health
  // still says "watching".
  let failed = 0;
  if (changed.length > 0) progress = { processed: 0, total: changed.length };
  // Timestamp of the last mid-pass partial `sessions` rebuild (first build only).
  let lastPartialRebuild = start;
  try {
    for (const { file, connector } of changed) {
      // Isolate per-file failures: a file DuckDB can't read at all (beyond the
      // per-line `ignore_errors` tolerance) must not abort the whole reindex and
      // wedge every other session. Skip it (its `files` row keeps the old mtime,
      // so a later edit retries it) and carry on.
      try {
        await ensurePricingTable();
        // Sessions the file held before this load: one it no longer carries
        // releases the copies it had beaten, as a removal does.
        const before = multiMachine && existing.has(file.path)
          ? (await queryRows(
              conn,
              `SELECT DISTINCT session_id FROM events WHERE file_path = ${sqlString(file.path)}`,
            )).map((r) => String(r.session_id ?? ''))
          : [];
        const handedOver = await loadFile(conn, connector, file, costExpr, local.id, multiMachine);
        for (const s of handedOver) editSessions.add(s);
        const after = (
          await queryRows(conn, `SELECT DISTINCT session_id FROM events WHERE file_path = ${sqlString(file.path)}`)
        ).map((r) => String(r.session_id ?? ''));
        if (before.length > 0) {
          const kept = new Set(after);
          const dropped = before.filter((s) => !kept.has(s));
          for (const s of dropped) editSessions.add(s);
          for (const p of await releaseShadowedCopies(conn, dropped)) {
            const prev = existing.get(p);
            if (prev) prev.mtime = -1;
          }
        }

        // Determine the session id from loaded events (filename usually matches,
        // but the event sessionId is authoritative).
        const sessionId = after[0] ?? null;
        if (sessionId) editSessions.add(sessionId);
        const cwdRows = await queryRows(
          conn,
          `SELECT cwd FROM events WHERE file_path = ${sqlString(file.path)} AND cwd IS NOT NULL LIMIT 1`,
        );
        const cwd = cwdRows.length > 0 ? String(cwdRows[0]?.cwd ?? '') : null;

        await conn.run(`
          INSERT OR REPLACE INTO files (path, mtime_ms, size_bytes, session_id, project_cwd, connector_id, indexed_at, machine_id)
          VALUES (${sqlString(file.path)}, ${file.mtimeMs}, ${file.size},
                  ${sessionId ? sqlString(sessionId) : 'NULL'},
                  ${cwd ? sqlString(cwd) : 'NULL'}, ${sqlString(connector.id)}, now(),
                  ${sqlString(file.machineId)})
        `);
        machineOfFile.set(file.path, file.machineId);
        reindexed += 1;
        failedLoads.delete(file.path);

        // During the first build (server not yet ready), periodically rebuild
        // the derived `sessions` so /api/projects grows while indexing instead
        // of staying empty until the pass finalizes. Deliberately excludes the
        // file-edits refresh (analytics-only) and the FTS rebuild + CHECKPOINT
        // (the expensive, WAL-hazardous part). Steady-state passes skip this.
        if (!ready && Date.now() - lastPartialRebuild >= PARTIAL_REBUILD_MS) {
          await electCanonicalUsage(conn);
          await rebuildSessions(conn, local.id);
          lastPartialRebuild = Date.now();
          dataVersion += 1;
        }
      } catch (err) {
        failed += 1;
        const prior = failedLoads.get(file.path);
        const attempts =
          prior && prior.mtime === file.mtimeMs && prior.size === file.size ? prior.attempts + 1 : 1;
        const delay = Math.min(FAILED_LOAD_BASE_DELAY_MS * 2 ** (attempts - 1), FAILED_LOAD_MAX_DELAY_MS);
        failedLoads.set(file.path, {
          mtime: file.mtimeMs,
          size: file.size,
          connectorId: connector.id,
          machineId: file.machineId,
          attempts,
          retryAtMs: Date.now() + delay,
        });
        console.warn(`claudescope: skipping unreadable transcript ${file.path}:`, err);
      } finally {
        // Skipped files still advance the counter so processed reaches total.
        if (progress) progress.processed += 1;
      }
    }

    // Nothing changed on disk: skip the (relatively expensive) derived-table
    // rebuild entirely. This keeps periodic auto-reindex polls cheap — they only
    // stat files and bail when there's no new data.
    //
    // `failed === 0` guard: loadFile is atomic, so a failed file leaves the
    // tables untouched and skipping the rebuild is correct today. The guard is
    // belt-and-braces — if a future non-atomic path ever half-applies a load,
    // this must not report a clean idle pass over an inconsistent index.
    // `!derivedDirty`: a prior pass's finalize may have thrown after `files`
    // already advanced — this pass must still run finalize even though it
    // sees no changes of its own.
    if (reindexed === 0 && removed === 0 && failed === 0 && !derivedDirty) {
      // The one thing an idle pass still owes: an FTS rebuild the debounce
      // skipped, possibly in an earlier process (the flag is persisted). This is
      // the debounce's trailing edge, so it runs regardless of the window. Only
      // the index — the rest of finalize is already current — and no
      // `dataVersion` bump: nothing the list consumers watch changed, and search
      // reads the index directly. A flush request needs no special case here: a
      // fresh index has nothing to rebuild.
      //
      // A regroup owed alone needs only `sessions`: no transcript changed, so
      // the elections and the FTS index are current.
      if (relinkOwed) {
        await rebuildSessions(conn, local.id);
        relinkOwed = false;
        dataVersion += 1;
      }
      if (ftsStale) await rebuildFtsIndex(conn);
      ready = true;
      return { reindexed, failed, durationMs: Date.now() - start };
    }

    // Carry this pass's touched sessions forward before finalize can throw,
    // so a failed finalize doesn't lose track of what it still owes.
    for (const s of editSessions) pendingEditSessions.add(s);

    // Test seam (see {@link failNextFinalizeForTests}): throw before finalize
    // does anything, to exercise the recovery path above.
    if (failNextFinalize) {
      failNextFinalize = false;
      throw new Error('injected finalize failure');
    }

    // Something changed (or a prior finalize never completed): re-elect the
    // usage-canonical rows globally, then rebuild derived tables + FTS so
    // additions, edits, and removals are all reflected.
    await electCanonicalUsage(conn);
    // Refresh code-impact rows for every session still owed one (this pass's,
    // plus any left over from a failed finalize), then re-elect the canonical
    // edit per (uuid, tool_use_id) globally (fork copies dedup).
    await refreshFileEdits(conn, pendingEditSessions);
    await electCanonicalEdits(conn);
    await rebuildSessions(conn, local.id);
    relinkOwed = false;
    // The FTS rebuild is the expensive half of finalize, so it — and only it —
    // is debounced: inside the window the pass records the debt and moves on,
    // leaving the derived tables (what the list page watches live) current.
    if (flushFts || Date.now() - lastFtsRebuildAt >= FTS_REBUILD_MIN_INTERVAL_MS) {
      await rebuildFtsIndex(conn);
    } else {
      await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES ('fts_stale', '1')`);
      ftsStale = true;
    }

    // Only clear once finalize has fully succeeded.
    derivedDirty = false;
    pendingEditSessions.clear();

    ready = true;
    dataVersion += 1;
    return { reindexed, failed, durationMs: Date.now() - start };
  } finally {
    // Progress stays visible through finalization ("finishing up"), then clears.
    progress = null;
  }
}
