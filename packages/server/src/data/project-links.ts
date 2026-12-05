/**
 * Project links: a remote machine's project grouped under a local project.
 *
 * A repo cloned at `/home/alice/src/foo` on one machine and `/Users/alice/src/foo`
 * on this one would otherwise list as two projects, since sessions group by
 * `project_cwd`. After every `sessions` rebuild, {@link applyProjectLinks}
 * rewrites the `project_cwd` of remote sessions whose project resolves to a
 * local one, so every reader that groups on that column follows with no
 * change of its own. `sessions.cwd` and `files.project_cwd` stay raw.
 *
 * Resolution ({@link resolveProjectLinks}) is a user rule first, then the
 * home-path match: the remote cwd's path under its machine's home dir, joined
 * onto the local home dir, must be a local project exactly. Rules live in
 * `project-map.json`; the last-known remote homes and the resolved list live
 * in the `meta` table, so neither is lost on a restart or a transient mirror
 * failure.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, sep } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { PROJECT_MAP_PATH, STATE_FILE_MODE, ensureStateDir } from '../config.js';
import { getConnection, queryRows, sqlString } from '../db/duckdb.js';
import { isMachineId, mirrorHome } from '../machine.js';

/** Most rules `project-map.json` may hold. */
export const MAX_PROJECT_LINK_RULES = 1000;
/** Longest cwd a rule may name, in UTF-16 code units. */
export const MAX_PROJECT_LINK_PATH = 4096;

const PROJECT_MAP_VERSION = 1;

/** A user rule: the remote project `(machineId, remoteCwd)` maps onto `localCwd`, or is kept apart when null. */
export interface ProjectLinkRule {
  machineId: string;
  remoteCwd: string;
  localCwd: string | null;
}

/** How one remote project resolved. */
export interface ProjectLink {
  machineId: string;
  /** The project's cwd as the remote machine recorded it. */
  remoteCwd: string;
  /** The local project it groups under, or null when it stays its own project. */
  localCwd: string | null;
  /** What linked it: a user rule, the home-path match, or nothing. */
  link: 'manual' | 'home-path' | null;
  /** The user rule saved for it, whether or not it took effect. */
  rule: 'link' | 'separate' | null;
}

/** A remote `(machine, project)` pair and the home dir its machine last reported. */
export interface RemoteProject {
  machineId: string;
  home?: string;
  projectCwd: string;
}

/** `project-map.json` exists but cannot be read or is not a valid rule file: it is never overwritten. */
export class ProjectMapCorruptError extends Error {
  constructor(path: string) {
    super(`${path} is not a valid project map; fix or remove it before changing project links`);
    this.name = 'ProjectMapCorruptError';
  }
}

/** A rule that cannot be saved: a malformed field, an oversized path, or one rule too many. */
export class ProjectLinkRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectLinkRuleError';
  }
}

/** A non-empty path of at most {@link MAX_PROJECT_LINK_PATH} code units: what a rule may name. */
export const validLinkPath = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && v.length <= MAX_PROJECT_LINK_PATH;

function validRule(v: unknown): v is ProjectLinkRule {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return isMachineId(o.machineId) && validLinkPath(o.remoteCwd) && (o.localCwd === null || validLinkPath(o.localCwd));
}

const ruleKey = (machineId: string, remoteCwd: string): string => `${machineId}\0${remoteCwd}`;

/** Logged once per process while the file stays corrupt, not on every rebuild. */
let warnedCorrupt = false;

/**
 * The rules in `project-map.json`. A missing file has none. A file that cannot
 * be read, does not parse, has another version, or holds any invalid rule or
 * too many rules applies none and reads `corrupt`, so a write refuses to
 * replace it. A repeated key keeps its last rule.
 */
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

/** The rules of a file a write may replace. */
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

/**
 * Save the rule for `(machineId, remoteCwd)`, replacing any earlier one: map it
 * onto `localCwd`, or keep it apart when null. Throws
 * {@link ProjectLinkRuleError} for an invalid field or a rule past the cap,
 * and {@link ProjectMapCorruptError} rather than overwrite an invalid file.
 */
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

/**
 * Remove the rule for `(machineId, remoteCwd)`, returning the project to
 * automatic matching. Returns whether a rule was removed; the file is written
 * only then. Throws {@link ProjectMapCorruptError} on an invalid file.
 */
export function deleteProjectLinkRule(machineId: string, remoteCwd: string, path: string = PROJECT_MAP_PATH): boolean {
  const rules = writableRules(path);
  const key = ruleKey(machineId, remoteCwd);
  const kept = rules.filter((r) => ruleKey(r.machineId, r.remoteCwd) !== key);
  if (kept.length === rules.length) return false;
  writeRules(path, kept);
  return true;
}

const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;

/** A Windows path with its drive letter upper-cased and every `/` as `\`. */
const windowsShape = (p: string): string => p.charAt(0).toUpperCase() + p.slice(1).replace(/\//g, '\\');

/**
 * A home dir without its trailing separators, or null for a root (`/`, `C:\`,
 * `C:/`), which would match every path on its machine.
 */
function trimmedHome(home: string, separators: RegExp): string | null {
  const trimmed = home.replace(separators, '');
  return trimmed === '' || /^[A-Za-z]:$/.test(trimmed) ? null : trimmed;
}

/**
 * The local cwd a remote cwd sits at relative to home: `remoteCwd` must be
 * `remoteHome` or lie under it, followed by a separator, so `/home/alicex` is
 * never under `/home/alice`. Under a POSIX home the separator is `/`; under a
 * Windows home (`X:\` or `X:/`) either separator is accepted anywhere and the
 * drive letter compares case-insensitively, as Windows itself resolves them;
 * the rest of the path compares exactly. The rest is split on `/` and `\`,
 * empty segments dropped, and joined onto `localHome` with `localSep`, with
 * no `..` normalisation and no filesystem access. Null when either home is
 * not absolute or is a root.
 */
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

/**
 * Resolve every remote project. Precedence:
 *   1. A rule mapping onto another current local project → `manual`.
 *   2. A remote cwd that is itself a local project → no link: it already
 *      groups with that project by cwd, and no rule can keep it apart.
 *   3. A keep-separate rule (`localCwd` null) → no link, and no automatic match.
 *   4. The home-path match ({@link homeRelativeCwd}) onto a current local
 *      project → `home-path`.
 * A rule whose target is not a current local project is inert: it is kept
 * (and reported as `rule: 'link'`), and the project resolves as if it had no
 * rule, so a vanished target falls back to automatic matching instead of
 * splitting the project.
 */
export function resolveProjectLinks(input: {
  localHome: string;
  localSep: string;
  localProjects: ReadonlySet<string>;
  remote: readonly RemoteProject[];
  rules: readonly ProjectLinkRule[];
}): ProjectLink[] {
  const rules = new Map(input.rules.map((r) => [ruleKey(r.machineId, r.remoteCwd), r]));
  return input.remote.map(({ machineId, home, projectCwd }) => {
    const rule = rules.get(ruleKey(machineId, projectCwd));
    const base = { machineId, remoteCwd: projectCwd, rule: rule ? (rule.localCwd === null ? 'separate' : 'link') : null } as const;
    if (rule?.localCwd != null && rule.localCwd !== projectCwd && input.localProjects.has(rule.localCwd)) {
      return { ...base, localCwd: rule.localCwd, link: 'manual' };
    }
    if (input.localProjects.has(projectCwd)) return { ...base, localCwd: null, link: null };
    if (rule && rule.localCwd === null) return { ...base, localCwd: null, link: null };
    const auto = home === undefined ? null : homeRelativeCwd(home, projectCwd, input.localHome, input.localSep);
    if (auto !== null && input.localProjects.has(auto)) return { ...base, localCwd: auto, link: 'home-path' };
    return { ...base, localCwd: null, link: null };
  });
}

// What the `meta` table holds, as last read or written through a connection,
// so a pass compares in memory and writes only on a change.
const persistedHomes = new WeakMap<DuckDBConnection, Map<string, string>>();
const persistedLinks = new WeakMap<DuckDBConnection, string>();
const persistedInputs = new WeakMap<DuckDBConnection, string>();
/** The `project-map.json` signature each connection last compared the inputs at (see {@link projectLinkInputsStale}). */
const checkedMapSignature = new WeakMap<DuckDBConnection, string>();

async function metaValue(conn: DuckDBConnection, key: string): Promise<string | null> {
  const rows = await queryRows(conn, `SELECT value FROM meta WHERE key = ${sqlString(key)}`);
  return rows.length > 0 && rows[0]!.value != null ? String(rows[0]!.value) : null;
}

async function setMetaValue(conn: DuckDBConnection, key: string, value: string): Promise<void> {
  await conn.run(`INSERT OR REPLACE INTO meta (key, value) VALUES (${sqlString(key)}, ${sqlString(value)})`);
}

/** The last-known remote homes of a connection, read from `meta.remote_homes` once. */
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
    } catch {
      // An unparsable value reads as no homes: a machine whose machine.json
      // reads this pass gets its home back, one whose read fails stays
      // without a home (and unlinked) until a read succeeds.
    }
    persistedHomes.set(conn, homes);
  }
  return homes;
}

/**
 * Bring the last-known remote homes in line with this pass's mirror scan: a
 * scanned machine's home replaces its entry (and a scanned machine with no
 * home loses it), a machine for which `keepLastKnown` holds (its
 * `machine.json` failed to read) keeps its entry, and every other machine
 * drops out. Writes `meta.remote_homes` only on a change and returns whether
 * it did, since a changed home can change the links.
 */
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

/** A digest of everything the links resolve from besides `sessions`: the remote homes and the rules. */
function linkInputsDigest(homes: ReadonlyMap<string, string>, rules: readonly ProjectLinkRule[]): string {
  const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const entries = [...homes].map((e) => JSON.stringify(e)).sort(byKey);
  const ruleEntries = rules.map((r) => JSON.stringify([r.machineId, r.remoteCwd, r.localCwd])).sort(byKey);
  return createHash('sha256').update(JSON.stringify([entries, ruleEntries])).digest('hex');
}

/** What a missing `meta.project_links_inputs` stands for: no homes and no rules, so a fresh index owes no regroup. */
const EMPTY_INPUTS_DIGEST = linkInputsDigest(new Map(), []);

/** `project-map.json`'s mtime and size, so a pass notices a hand edit with one stat. */
function mapSignature(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

/**
 * Whether the inputs the stored links were resolved from differ from the
 * current ones. A rule saved, or a home persisted, just before a stop leaves
 * `sessions` grouped by the old inputs, and the regroup request was only in
 * memory; a hand edit of `project-map.json` (fixing a corrupt file, as a
 * refused write asks) reaches no route at all. Compared on a connection's
 * first pass and whenever the file's mtime or size changed since; other
 * changes in the same process are signalled directly. With no remote machine
 * the links are empty whatever the inputs, so the rules are not read.
 */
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

// The resolved links of the last `sessions` rebuild, or of the boot seed.
// Module-global like the machines map: the routes read it without a query.
let projectLinks: readonly ProjectLink[] = [];
/** Whether a rebuild resolved the links in this process; a late boot seed then leaves them alone. */
let resolved = false;

/** Every remote project and how it resolved, as of the last `sessions` rebuild. */
export function getProjectLinks(): readonly ProjectLink[] {
  return projectLinks;
}

/** Test seam: forget the resolved links, as a process restart does. */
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

/** The well-shaped entries of a stored snapshot; anything else is dropped, never served. */
function parseLinks(raw: string | null): ProjectLink[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(validLink) : [];
  } catch {
    return [];
  }
}

/** Fill the resolved links from `meta.project_links`, so they are served before the first pass rebuilds `sessions`. */
export async function seedProjectLinks(): Promise<void> {
  const conn = await getConnection();
  const raw = await metaValue(conn, 'project_links');
  if (resolved) return;
  persistedLinks.set(conn, raw ?? '[]');
  projectLinks = parseLinks(raw);
}

/**
 * Group remote projects under the local projects they resolve to, by
 * rewriting `sessions.project_cwd`. Runs at the end of a `sessions` rebuild:
 * both sides are read before anything changes, then one `UPDATE … FROM` over
 * a staged list applies every link at once, so no link can chain onto
 * another's result. No transaction: the connection is shared with the routes.
 * The snapshot and a digest of the inputs are stored after the UPDATE. With
 * no remote machine known there is nothing to link: no query and no rule
 * read, and the snapshot empties (the last remote machine may just have gone).
 */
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
      `SELECT DISTINCT machine_id, project_cwd FROM sessions
       WHERE machine_id <> ${local} AND project_cwd IS NOT NULL
       ORDER BY machine_id, project_cwd`,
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
  if (values.length > 0) {
    await conn.run(`
      UPDATE sessions SET project_cwd = m.local_cwd
      FROM (VALUES ${values.join(', ')}) AS m(machine_id, remote_cwd, local_cwd)
      WHERE sessions.machine_id = m.machine_id AND sessions.project_cwd = m.remote_cwd
    `);
  }

  await storeLinks(conn, links, linkInputsDigest(homes, rules));
}

/** Store the snapshot, then the digest of the inputs it was resolved from; each written only on a change. */
async function storeLinks(conn: DuckDBConnection, links: ProjectLink[], digest: string): Promise<void> {
  const json = JSON.stringify(links);
  let persisted = persistedLinks.get(conn);
  if (persisted === undefined) persisted = (await metaValue(conn, 'project_links')) ?? '[]';
  if (persisted !== json) await setMetaValue(conn, 'project_links', json);
  persistedLinks.set(conn, json);

  // Last, so a stop before it leaves the old digest and the next process regroups.
  let storedDigest = persistedInputs.get(conn);
  if (storedDigest === undefined) storedDigest = (await metaValue(conn, 'project_links_inputs')) ?? EMPTY_INPUTS_DIGEST;
  if (storedDigest !== digest) await setMetaValue(conn, 'project_links_inputs', digest);
  persistedInputs.set(conn, digest);

  projectLinks = links;
  resolved = true;
}
