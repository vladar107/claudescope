import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, sep } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { PROJECT_MAP_PATH, STATE_FILE_MODE, ensureStateDir } from '../../config.js';
import { STAGE_DB, getConnection, queryRows, sqlString } from '../../db/duckdb.js';
import { isMachineId, mirrorHome } from '../../machine.js';

export const MAX_PROJECT_LINK_RULES = 1000;
export const MAX_PROJECT_LINK_PATH = 4096;

const PROJECT_MAP_VERSION = 1;
// Bump when resolveProjectLinks changes, so an existing index regroups on upgrade.
const LINK_RESOLVER_VERSION = 2;

export interface ProjectLinkRule {
  machineId: string;
  remoteCwd: string;
  localCwd: string | null;
}

export interface ProjectLink {
  machineId: string;
  remoteCwd: string;
  localCwd: string | null;
  link: 'manual' | 'home-path' | null;
  rule: 'link' | 'separate' | null;
}

export interface RemoteProject {
  machineId: string;
  home?: string;
  projectCwd: string;
}

export class ProjectMapCorruptError extends Error {
  constructor(path: string) {
    super(`${path} is not a valid project map; fix or remove it before changing project links`);
    this.name = 'ProjectMapCorruptError';
  }
}

export class ProjectLinkRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectLinkRuleError';
  }
}

export const validLinkPath = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && v.length <= MAX_PROJECT_LINK_PATH;

function validRule(v: unknown): v is ProjectLinkRule {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return isMachineId(o.machineId) && validLinkPath(o.remoteCwd) && (o.localCwd === null || validLinkPath(o.localCwd));
}

const ruleKey = (machineId: string, remoteCwd: string): string => `${machineId}\0${remoteCwd}`;

let warnedCorrupt = false;

export function readProjectLinkRules(path: string = PROJECT_MAP_PATH): { rules: ProjectLinkRule[]; corrupt: boolean } {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { rules: [], corrupt: false };
    return corruptMap(path);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return corruptMap(path);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return corruptMap(path);
  const o = parsed as Record<string, unknown>;
  if (o.version !== PROJECT_MAP_VERSION || !Array.isArray(o.links)) return corruptMap(path);
  if (o.links.length > MAX_PROJECT_LINK_RULES || !o.links.every(validRule)) return corruptMap(path);
  warnedCorrupt = false;
  const byKey = new Map<string, ProjectLinkRule>();
  for (const r of o.links) {
    byKey.set(ruleKey(r.machineId, r.remoteCwd), { machineId: r.machineId, remoteCwd: r.remoteCwd, localCwd: r.localCwd });
  }
  return { rules: [...byKey.values()], corrupt: false };
}

function corruptMap(path: string): { rules: ProjectLinkRule[]; corrupt: boolean } {
  if (!warnedCorrupt) {
    warnedCorrupt = true;
    console.warn(`claudescope: ${path} is not a valid project map; ignoring its project links`);
  }
  return { rules: [], corrupt: true };
}

function writableRules(path: string): ProjectLinkRule[] {
  const { rules, corrupt: isCorrupt } = readProjectLinkRules(path);
  if (isCorrupt) throw new ProjectMapCorruptError(path);
  return rules;
}

function writeRules(path: string, rules: ProjectLinkRule[]): void {
  ensureStateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: PROJECT_MAP_VERSION, links: rules }, null, 2)}\n`, {
      mode: STATE_FILE_MODE,
    });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function setProjectLinkRule(
  machineId: string,
  remoteCwd: string,
  localCwd: string | null,
  path: string = PROJECT_MAP_PATH,
): void {
  const rule = { machineId, remoteCwd, localCwd };
  if (!validRule(rule)) {
    throw new ProjectLinkRuleError(
      `a project link needs a machine id and paths of 1 to ${MAX_PROJECT_LINK_PATH} characters`,
    );
  }
  const rules = writableRules(path);
  const key = ruleKey(machineId, remoteCwd);
  const at = rules.findIndex((r) => ruleKey(r.machineId, r.remoteCwd) === key);
  if (at >= 0) rules[at] = rule;
  else if (rules.length >= MAX_PROJECT_LINK_RULES) {
    throw new ProjectLinkRuleError(`at most ${MAX_PROJECT_LINK_RULES} project links can be saved`);
  } else rules.push(rule);
  writeRules(path, rules);
}

export function deleteProjectLinkRule(machineId: string, remoteCwd: string, path: string = PROJECT_MAP_PATH): boolean {
  const rules = writableRules(path);
  const key = ruleKey(machineId, remoteCwd);
  const kept = rules.filter((r) => ruleKey(r.machineId, r.remoteCwd) !== key);
  if (kept.length === rules.length) return false;
  writeRules(path, kept);
  return true;
}

const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;

const windowsShape = (p: string): string => p.charAt(0).toUpperCase() + p.slice(1).replace(/\//g, '\\');

function trimmedHome(home: string, separators: RegExp): string | null {
  const trimmed = home.replace(separators, '');
  return trimmed === '' || /^[A-Za-z]:$/.test(trimmed) ? null : trimmed;
}

export function homeRelativeCwd(
  remoteHome: string,
  remoteCwd: string,
  localHome: string,
  localSep: string,
): string | null {
  const windows = WINDOWS_ABSOLUTE.test(remoteHome);
  if (!windows && !remoteHome.startsWith('/')) return null;
  const shape = windows ? windowsShape : (p: string) => p;
  const separator = windows ? '\\' : '/';
  const home = trimmedHome(shape(remoteHome), windows ? /\\+$/ : /\/+$/);
  const local = trimmedHome(localHome, localSep === '/' ? /\/+$/ : /[\\/]+$/);
  if (home === null || local === null) return null;
  const cwd = shape(remoteCwd);
  let rest: string;
  if (cwd === home) rest = '';
  else if (cwd.startsWith(home + separator)) rest = cwd.slice(home.length + 1);
  else return null;
  const segments = rest.split(/[\\/]/).filter((s) => s !== '');
  return segments.length === 0 ? local : `${local}${localSep}${segments.join(localSep)}`;
}

export function resolveProjectLinks(input: {
  localHome: string;
  localSep: string;
  localProjects: ReadonlySet<string>;
  remote: readonly RemoteProject[];
  rules: readonly ProjectLinkRule[];
}): ProjectLink[] {
  const rules = new Map(input.rules.map((r) => [ruleKey(r.machineId, r.remoteCwd), r]));
  const homeMatches = new Map<string, { machines: Set<string>; cwds: Set<string> }>();
  const resolved = input.remote.map(({ machineId, home, projectCwd }): { link: ProjectLink; homeCwd: string | null } => {
    const rule = rules.get(ruleKey(machineId, projectCwd));
    const base = { machineId, remoteCwd: projectCwd, rule: rule ? (rule.localCwd === null ? 'separate' : 'link') : null } as const;
    const unlinked: ProjectLink = { ...base, localCwd: null, link: null };
    if (rule?.localCwd != null && rule.localCwd !== projectCwd && input.localProjects.has(rule.localCwd)) {
      return { link: { ...base, localCwd: rule.localCwd, link: 'manual' }, homeCwd: null };
    }
    if (input.localProjects.has(projectCwd)) return { link: unlinked, homeCwd: null };
    if (rule && rule.localCwd === null) return { link: unlinked, homeCwd: null };
    const homeCwd = home === undefined ? null : homeRelativeCwd(home, projectCwd, input.localHome, input.localSep);
    if (homeCwd !== null) {
      const match = homeMatches.get(homeCwd) ?? { machines: new Set(), cwds: new Set() };
      match.machines.add(machineId);
      match.cwds.add(projectCwd);
      homeMatches.set(homeCwd, match);
    }
    return { link: unlinked, homeCwd };
  });

  // Remotes that already share one raw cwd group without a link, so their project id stays as it is.
  const mergesRemotes = (homeCwd: string): boolean => {
    const match = homeMatches.get(homeCwd)!;
    return match.machines.size > 1 && match.cwds.size > 1;
  };
  return resolved.map(({ link, homeCwd }) => {
    if (homeCwd === null || homeCwd === link.remoteCwd) return link;
    if (!input.localProjects.has(homeCwd) && !mergesRemotes(homeCwd)) return link;
    return { ...link, localCwd: homeCwd, link: 'home-path' };
  });
}

const persistedHomes = new WeakMap<DuckDBConnection, Map<string, string>>();
const persistedLinks = new WeakMap<DuckDBConnection, string>();
const persistedInputs = new WeakMap<DuckDBConnection, string>();
const checkedMapSignature = new WeakMap<DuckDBConnection, string>();

async function metaValue(conn: DuckDBConnection, key: string): Promise<string | null> {
  const rows = await queryRows(conn, `SELECT value FROM meta WHERE key = ${sqlString(key)}`);
  return rows.length > 0 && rows[0]!.value != null ? String(rows[0]!.value) : null;
}

async function setMetaValue(conn: DuckDBConnection, key: string, value: string): Promise<void> {
  await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES (${sqlString(key)}, ${sqlString(value)})`);
}

async function remoteHomes(conn: DuckDBConnection): Promise<Map<string, string>> {
  let homes = persistedHomes.get(conn);
  if (!homes) {
    homes = new Map();
    try {
      const parsed: unknown = JSON.parse((await metaValue(conn, 'remote_homes')) ?? '{}');
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [id, home] of Object.entries(parsed)) {
          const valid = mirrorHome(home);
          if (isMachineId(id) && valid !== undefined) homes.set(id, valid);
        }
      }
    } catch {}
    persistedHomes.set(conn, homes);
  }
  return homes;
}

export async function refreshRemoteHomes(
  conn: DuckDBConnection,
  scanned: readonly { id: string; home?: string }[],
  keepLastKnown: (machineId: string) => boolean,
): Promise<boolean> {
  const current = await remoteHomes(conn);
  const next = new Map<string, string>();
  for (const [id, home] of current) if (keepLastKnown(id)) next.set(id, home);
  for (const m of scanned) if (m.home !== undefined) next.set(m.id, m.home);
  if (next.size === current.size && [...next].every(([id, home]) => current.get(id) === home)) return false;
  const sorted = [...next].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  await setMetaValue(conn, 'remote_homes', JSON.stringify(Object.fromEntries(sorted)));
  persistedHomes.set(conn, next);
  return true;
}

function linkInputsDigest(homes: ReadonlyMap<string, string>, rules: readonly ProjectLinkRule[]): string {
  const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const entries = [...homes].map((e) => JSON.stringify(e)).sort(byKey);
  const ruleEntries = rules.map((r) => JSON.stringify([r.machineId, r.remoteCwd, r.localCwd])).sort(byKey);
  return createHash('sha256').update(JSON.stringify([LINK_RESOLVER_VERSION, entries, ruleEntries])).digest('hex');
}

const EMPTY_INPUTS_DIGEST = linkInputsDigest(new Map(), []);

function mapSignature(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

export async function projectLinkInputsStale(conn: DuckDBConnection, hasRemoteMachine: boolean): Promise<boolean> {
  const signature = mapSignature(PROJECT_MAP_PATH);
  if (checkedMapSignature.get(conn) === signature) return false;
  checkedMapSignature.set(conn, signature);
  let stored = persistedInputs.get(conn);
  if (stored === undefined) {
    stored = (await metaValue(conn, 'project_links_inputs')) ?? EMPTY_INPUTS_DIGEST;
    persistedInputs.set(conn, stored);
  }
  const current = hasRemoteMachine
    ? linkInputsDigest(await remoteHomes(conn), readProjectLinkRules().rules)
    : EMPTY_INPUTS_DIGEST;
  return stored !== current;
}

let projectLinks: readonly ProjectLink[] = [];
let resolved = false;

export function getProjectLinks(): readonly ProjectLink[] {
  return projectLinks;
}

export function resetProjectLinksForTests(): void {
  projectLinks = [];
  resolved = false;
}

function validLink(v: unknown): v is ProjectLink {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    isMachineId(o.machineId) &&
    validLinkPath(o.remoteCwd) &&
    (o.localCwd === null || validLinkPath(o.localCwd)) &&
    (o.link === null || o.link === 'manual' || o.link === 'home-path') &&
    (o.rule === null || o.rule === 'link' || o.rule === 'separate')
  );
}

function parseLinks(raw: string | null): ProjectLink[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(validLink) : [];
  } catch {
    return [];
  }
}

export async function seedProjectLinks(): Promise<void> {
  const conn = await getConnection();
  const raw = await metaValue(conn, 'project_links');
  if (resolved) return;
  persistedLinks.set(conn, raw ?? '[]');
  projectLinks = parseLinks(raw);
}

const REMOTE_CWDS = `${STAGE_DB}.remote_project_cwds`;

// A link overwrites sessions.project_cwd, but a new local project can link a session that was not rebuilt.
export async function recordRemoteCwds(conn: DuckDBConnection, localMachineId: string, only: string[] | null): Promise<void> {
  const remote = `SELECT id, machine_id, project_cwd FROM sessions
    WHERE machine_id <> ${sqlString(localMachineId)} AND project_cwd IS NOT NULL`;
  if (only === null) {
    await conn.run(`CREATE OR REPLACE TABLE ${REMOTE_CWDS} AS ${remote}`);
    return;
  }
  const ids = only.map(sqlString).join(', ');
  await conn.run(`DELETE FROM ${REMOTE_CWDS} WHERE id IN (${ids})`);
  await conn.run(`INSERT INTO ${REMOTE_CWDS} ${remote} AND id IN (${ids})`);
}

export async function applyProjectLinks(
  conn: DuckDBConnection,
  localMachineId: string,
  hasRemoteMachine: boolean,
): Promise<void> {
  if (!hasRemoteMachine) {
    await storeLinks(conn, [], EMPTY_INPUTS_DIGEST);
    return;
  }
  const local = sqlString(localMachineId);
  const localProjects = new Set(
    (
      await queryRows(
        conn,
        `SELECT DISTINCT project_cwd FROM sessions WHERE machine_id = ${local} AND project_cwd IS NOT NULL`,
      )
    ).map((r) => String(r.project_cwd)),
  );
  const homes = await remoteHomes(conn);
  const remote = (
    await queryRows(
      conn,
      `SELECT DISTINCT machine_id, project_cwd FROM ${REMOTE_CWDS} ORDER BY machine_id, project_cwd`,
    )
  ).map((r) => {
    const machineId = String(r.machine_id);
    return { machineId, home: homes.get(machineId), projectCwd: String(r.project_cwd) };
  });

  const rules = readProjectLinkRules().rules;
  const links = resolveProjectLinks({ localHome: homedir(), localSep: sep, localProjects, remote, rules });

  const values = links
    .filter((l) => l.localCwd !== null && l.localCwd !== l.remoteCwd)
    .map((l) => `(${sqlString(l.machineId)}, ${sqlString(l.remoteCwd)}, ${sqlString(l.localCwd!)})`);
  const linked = values.length > 0 ? `VALUES ${values.join(', ')}` : 'SELECT NULL, NULL, NULL WHERE FALSE';
  await conn.run(`
    UPDATE sessions SET project_cwd = target.cwd
    FROM (
      SELECT r.id, COALESCE(m.local_cwd, r.project_cwd) AS cwd
      FROM ${REMOTE_CWDS} r
      LEFT JOIN (${linked}) AS m(machine_id, remote_cwd, local_cwd)
        ON m.machine_id = r.machine_id AND m.remote_cwd = r.project_cwd
    ) AS target
    WHERE sessions.id = target.id AND sessions.project_cwd IS DISTINCT FROM target.cwd
  `);

  await storeLinks(conn, links, linkInputsDigest(homes, rules));
}

async function storeLinks(conn: DuckDBConnection, links: ProjectLink[], digest: string): Promise<void> {
  const json = JSON.stringify(links);
  let persisted = persistedLinks.get(conn);
  if (persisted === undefined) persisted = (await metaValue(conn, 'project_links')) ?? '[]';
  if (persisted !== json) await setMetaValue(conn, 'project_links', json);
  persistedLinks.set(conn, json);

  let storedDigest = persistedInputs.get(conn);
  if (storedDigest === undefined) storedDigest = (await metaValue(conn, 'project_links_inputs')) ?? EMPTY_INPUTS_DIGEST;
  if (storedDigest !== digest) await setMetaValue(conn, 'project_links_inputs', digest);
  persistedInputs.set(conn, digest);

  projectLinks = links;
  resolved = true;
}
