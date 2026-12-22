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

let ready = false;
let inFlight: Promise<ReindexResponse> | null = null;
let progress: IndexingProgress | null = null;
let dataVersion = 0;

// File timestamps advance before finalize, so an idle pass may still owe a rebuild.
let derivedDirty = false;
let pendingEditSessions = new Set<string>();
let relinkOwed = false;
// A pass already rebuilding sessions could clear a request it never saw.
let relinkRequested = false;
let failNextFinalize = false;
export function failNextFinalizeForTests(): void {
  failNextFinalize = true;
}

// Repeated failures on large files would stall every query on the shared connection.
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

export function expireFailedLoadBackoffForTests(): void {
  for (const meta of failedLoads.values()) meta.retryAtMs = 0;
}

const PARTIAL_REBUILD_MS = Number(process.env.PARTIAL_REBUILD_MS ?? 3000);

const FTS_REBUILD_MIN_INTERVAL_MS = (() => {
  const raw = Number(process.env.FTS_REBUILD_MIN_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 60_000;
})();
let lastFtsRebuildAt = 0;
let ftsStale: boolean | null = null;

export function isIndexReady(): boolean {
  return ready;
}

export function isReindexInFlight(): boolean {
  return inFlight !== null;
}

let rebuilding = false;
export function isRebuildInFlight(): boolean {
  return rebuilding;
}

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

const RATE_FIELDS = [
  ['input', 'input', 'input_tokens'],
  ['output', 'output', 'output_tokens'],
  ['cacheWrite', 'cache_write', 'cache_write_tokens'],
  ['cacheRead', 'cache_read', 'cache_read_tokens'],
] as const satisfies readonly (readonly [keyof PricingConfig['models'][string], string, string])[];

const FAST_RATE_COLUMNS = {
  input: 'fast_input',
  output: 'fast_output',
  cacheWrite: 'fast_cache_write',
  cacheRead: 'fast_cache_read',
} as const satisfies Record<(typeof RATE_FIELDS)[number][0], string>;

const EVENTS_ALIAS = 'ev';

const RATES_ALIAS = 'pr';

const PRICED_MODEL = `COALESCE(${EVENTS_ALIAS}.pricing_model, ${EVENTS_ALIAS}.model)`;

const STAGE_SUFFIX = 'load';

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

function effective1hRate(rates: PricingConfig['models'][string]): number {
  return rates.cacheWrite1h ?? 2 * rates.input;
}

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

function buildCostExpr(pricing: PricingConfig): string {
  const rateExpr = (field: keyof PricingConfig['models'][string], column: string): string => {
    const cases: string[] = [];
    for (const [family, rates] of Object.entries(pricing.families ?? {})) {
      const pat = sqlString(`%${family.toLowerCase()}%`);
      cases.push(`WHEN lower(${PRICED_MODEL}) LIKE ${pat} THEN ${rates[field]}`);
    }
    const familyExpr =
      cases.length > 0 ? `CASE ${cases.join(' ')} ELSE ${pricing.default[field]} END` : `${pricing.default[field]}`;
    const standardModelExpr = `COALESCE(${RATES_ALIAS}.${column}, ${familyExpr})`;
    const fastColumn = field in FAST_RATE_COLUMNS ? FAST_RATE_COLUMNS[field as keyof typeof FAST_RATE_COLUMNS] : null;
    const modelExpr = fastColumn
      ? `CASE WHEN ${EVENTS_ALIAS}.speed = 'fast' THEN COALESCE(${RATES_ALIAS}.${fastColumn}, ${standardModelExpr}) ELSE ${standardModelExpr} END`
      : standardModelExpr;
    const providerCases: string[] = [];
    for (const [id, rates] of Object.entries(pricing.providers ?? {})) {
      const pat = sqlString(id.toLowerCase());
      providerCases.push(`WHEN lower(${EVENTS_ALIAS}.provider) = ${pat} THEN ${rates[field]}`);
    }
    return providerCases.length > 0
      ? `CASE ${providerCases.join(' ')} ELSE ${modelExpr} END`
      : modelExpr;
  };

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

type MachineFile = DiscoveredFile & { machineId: string };

function discoveryKey(connectorId: string, machineId: string): string {
  return `${connectorId}\u0000${machineId}`;
}

interface MirrorScan {
  machines: MirrorMachine[];
  failedMachines: Set<string>;
  unreadable: boolean;
}

const warnedMirror = new Set<string>();
function warnMirrorOnce(key: string, message: string): void {
  if (warnedMirror.has(key)) return;
  warnedMirror.add(key);
  console.warn(`claudescope: ${message}`);
}

// A temporarily unreadable mirror must keep its indexed sessions.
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

const fileMachines = new WeakMap<DuckDBConnection, Map<string, string>>();

const machinesSnapshot = new WeakMap<DuckDBConnection, MachineRow[]>();

export interface KnownMachine {
  name: string;
  isLocal: boolean;
}

let knownMachines: ReadonlyMap<string, KnownMachine> = new Map();

export function getKnownMachines(): ReadonlyMap<string, KnownMachine> {
  return knownMachines;
}

function hasRemoteMachine(): boolean {
  for (const m of knownMachines.values()) if (!m.isLocal) return true;
  return false;
}

export function resetKnownMachinesForTests(): void {
  knownMachines = new Map();
}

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

export async function seedKnownMachines(): Promise<void> {
  const rows = await machineRows(await getConnection());
  knownMachines = new Map(rows.map((r) => [r.id, { name: r.name, isLocal: r.is_local }]));
}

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

async function deleteFileRows(conn: DuckDBConnection, path: string): Promise<void> {
  const p = sqlString(path);
  await conn.run(`DELETE FROM titles   WHERE session_id IN (SELECT DISTINCT session_id FROM events WHERE file_path = ${p})`);
  await conn.run(`DELETE FROM pr_links WHERE session_id IN (SELECT DISTINCT session_id FROM events WHERE file_path = ${p})`);
  await conn.run(`DELETE FROM events WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM compactions WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM shadowed_sessions WHERE file_path = ${p}`);
  await conn.run(`DELETE FROM files WHERE path = ${p}`);
  fileMachines.get(conn)?.delete(path);
}

function machineOutranks(a: string, b: string, localId: string): boolean {
  if (a === b) return false;
  if (a === localId) return true;
  if (b === localId) return false;
  return a < b;
}

const pairValue = (filePath: string, sessionId: string): string =>
  `(${sqlString(filePath)}, ${sqlString(sessionId)})`;

interface Shadowing {
  lost: string[];
  beaten: Map<string, string[]>;
}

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

async function loadFile(
  conn: DuckDBConnection,
  connector: AgentConnector,
  file: MachineFile,
  costExpr: string,
  localId: string,
  shadowCheck: boolean,
): Promise<string[]> {
  const path = sqlString(file.path);
  await connector.prepare?.(file.path);

  // Stage before deleting old rows because a transaction would also capture concurrent HTTP queries.
  const stagedEvents = `stage_events_${STAGE_SUFFIX}`;
  const stagedTitles = `stage_titles_${STAGE_SUFFIX}`;
  const stagedPrLinks = `stage_pr_links_${STAGE_SUFFIX}`;
  const stagedCompactions = `stage_compactions_${STAGE_SUFFIX}`;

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
      ev.nested_tool_names,
      hash(ev.file_path, ev.uuid) AS doc_id
    FROM (
      ${connector.eventsProjectionSql(file.path)}
    ) AS ev
    -- Guardian usage rows price at the PARENT thread's model (pricing_model),
    -- never their own unpriceable codex-auto-review id — see buildCostExpr.
    LEFT JOIN pricing_rates ${RATES_ALIAS} ON ${RATES_ALIAS}.model = ${PRICED_MODEL}
  `);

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

  await conn.run(`DELETE FROM titles   WHERE session_id IN (SELECT DISTINCT session_id FROM events WHERE file_path = ${path})`);
  await conn.run(`DELETE FROM pr_links WHERE session_id IN (SELECT DISTINCT session_id FROM events WHERE file_path = ${path})`);
  await conn.run(`DELETE FROM events WHERE file_path = ${path}`);
  await conn.run(`DELETE FROM compactions WHERE file_path = ${path}`);
  await conn.run(`DELETE FROM shadowed_sessions WHERE file_path = ${path}`);
  if (beatenPairs.length > 0) {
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

async function electCanonicalUsage(conn: DuckDBConnection): Promise<void> {
  await conn.run(`UPDATE events SET usage_canonical = (message_id IS NULL AND forked_from_session_id IS NULL)`);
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
      -- tie-break is lexicographic. A ts tie between DIFFERENT calls needs a
      -- coarse clock; a connector with one and prompt-sized usage must give
      -- its rows uuids that sort in append order.)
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

  const CHUNK = 1000;
  for (let i = 0; i < updates.length; i += CHUNK) {
    await conn.run(`
      UPDATE sessions SET title = v.title, title_derived = TRUE
      FROM (VALUES ${updates.slice(i, i + CHUNK).join(', ')}) AS v(id, title)
      WHERE sessions.id = v.id
    `);
  }
}

async function rebuildFtsIndex(conn: DuckDBConnection): Promise<void> {
  // Forks reuse UUIDs, but match_bm25 requires a unique key.
  await conn.run(`
    PRAGMA create_fts_index(
      'events', 'doc_id', 'text_content', ignore='[^a-z0-9]+', overwrite=1
    )
  `);
  await conn.run(`DELETE FROM meta WHERE key = 'fts_stale'`);
  // DuckDB can fail to replay FTS schema changes from the WAL after a crash.
  await conn.run('CHECKPOINT');
  ftsStale = false;
  lastFtsRebuildAt = Date.now();
}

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
    if (inFlight === pass) inFlight = null;
  }
}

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

export async function rebuildIndex(): Promise<ReindexResponse> {
  if (rebuilding && inFlight) return inFlight;
  const prior = inFlight;
  rebuilding = true;
  const run = (async (): Promise<ReindexResponse> => {
    if (prior) await prior.catch(() => {});
    ready = false;
    try {
      await closeConnection();
      discardDbFiles();
      await getConnection();
      ftsStale = false;
      lastFtsRebuildAt = 0;
      failedLoads.clear();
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
  if (ftsStale === null) {
    const staleRows = await queryRows(conn, `SELECT value FROM meta WHERE key = 'fts_stale'`);
    ftsStale = staleRows.length > 0 && String(staleRows[0]?.value ?? '') === '1';
  }
  const pricing = loadPricing();
  const costExpr = buildCostExpr(pricing);
  let pricingSynced = false;
  const ensurePricingTable = async (): Promise<void> => {
    if (pricingSynced) return;
    await syncPricingTable(conn, pricing);
    pricingSynced = true;
  };

  // A failed discovery must preserve both indexed rows and cached transcripts.
  const local = localMachine();
  const mirror = scanMirror(local.id);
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
  const preserved = (connectorId: string | null, machineId: string | null): boolean => {
    if (machineId !== null && machineId !== local.id) {
      if (mirror.unreadable || mirror.failedMachines.has(machineId)) return true;
    }
    const owner = machineId !== null && scannedMachines.has(machineId) ? machineId : local.id;
    return connectorId !== null && failedDiscovery.has(discoveryKey(connectorId, owner));
  };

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
  const multiMachine =
    discovered.some(({ file }) => file.machineId !== local.id) ||
    [...existing.values()].some((m) => m.machineId !== local.id);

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
  const homesChanged = await refreshRemoteHomes(
    conn,
    mirror.machines,
    (id) => mirror.unreadable || mirror.failedMachines.has(id),
  );
  if (homesChanged || (await projectLinkInputsStale(conn, hasRemoteMachine()))) relinkOwed = true;

  const discoveredPaths = new Set(discovered.map((d) => d.file.path));

  const editSessions = new Set<string>();

  let removed = 0;
  for (const [path, meta] of existing) {
    if (!discoveredPaths.has(path) && !preserved(meta.connectorId, meta.machineId)) {
      const gone = await queryRows(
        conn,
        `SELECT DISTINCT session_id FROM events WHERE file_path = ${sqlString(path)}`,
      );
      for (const r of gone) editSessions.add(String(r.session_id ?? ''));
      await deleteFileRows(conn, path);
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
    return !(
      prev &&
      prev.mtime === file.mtimeMs &&
      prev.size === file.size &&
      prev.machineId === file.machineId
    );
  });

  if (changed.length > 0 || removed > 0) derivedDirty = true;

  let reindexed = 0;
  let failed = 0;
  if (changed.length > 0) progress = { processed: 0, total: changed.length };
  let lastPartialRebuild = start;
  try {
    for (const { file, connector } of changed) {
      try {
        await ensurePricingTable();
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
        if (progress) progress.processed += 1;
      }
    }

    if (reindexed === 0 && removed === 0 && failed === 0 && !derivedDirty) {
      if (relinkOwed) {
        await rebuildSessions(conn, local.id);
        relinkOwed = false;
        dataVersion += 1;
      }
      if (ftsStale) await rebuildFtsIndex(conn);
      ready = true;
      return { reindexed, failed, durationMs: Date.now() - start };
    }

    for (const s of editSessions) pendingEditSessions.add(s);

    if (failNextFinalize) {
      failNextFinalize = false;
      throw new Error('injected finalize failure');
    }

    await electCanonicalUsage(conn);
    await refreshFileEdits(conn, pendingEditSessions);
    await electCanonicalEdits(conn);
    await rebuildSessions(conn, local.id);
    relinkOwed = false;
    if (flushFts || Date.now() - lastFtsRebuildAt >= FTS_REBUILD_MIN_INTERVAL_MS) {
      await rebuildFtsIndex(conn);
    } else {
      await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES ('fts_stale', '1')`);
      ftsStale = true;
    }

    derivedDirty = false;
    pendingEditSessions.clear();

    ready = true;
    dataVersion += 1;
    return { reindexed, failed, durationMs: Date.now() - start };
  } finally {
    progress = null;
  }
}
