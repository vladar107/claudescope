/**
 * Settings → Sync tab: backend, secret, passphrase, machine name, download,
 * intervals, the per-project upload list, status, and the sync actions.
 *
 * Registry settings (group `sync`) stay in the page's draft and are saved by
 * Save Changes. Everything else (secret, passphrase, projects, runs, purge,
 * forget, mirror delete) is an immediate call to `/api/sync/*`. Calls that
 * reach the bucket are disabled while a sync row is unsaved, so they never
 * run against a target the user is still editing.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Download, Upload } from 'lucide-react';
import type {
  EditableSetting,
  MachineInfo,
  ProjectMeta,
  SettingValue,
  SyncApiError,
  SyncApiErrorCode,
  SyncError,
  SyncMissing,
  SyncResponse,
} from '@claudescope/shared';
import { ApiError, api } from '../../api/client.js';
import { ConfirmDialog, ErrorBox, SearchField, Spinner } from '../../components';
import { formatBytes, timeAgo } from '../browse/format.js';
import { SettingRow } from './SettingRow.js';

/** Fixed text per API error code: a response body is never rendered as-is. */
const API_ERROR_TEXT: Record<SyncApiErrorCode, string> = {
  'invalid-body': 'The request was malformed.',
  'not-configured': 'Sync is not configured yet.',
  'download-off': 'Download is off, so there is nothing to pull.',
  'invalid-secret': 'That secret access key is not valid.',
  'invalid-passphrase': 'A new passphrase needs at least 12 characters.',
  'not-initialized': 'This bucket has no sync data yet.',
  'wrong-passphrase': 'Wrong passphrase for this bucket.',
  'kdf-mismatch':
    'The bucket’s key settings differ from the ones saved here. Delete the local keys or check the bucket.',
  busy: 'Another passphrase check is running. Try again in a moment.',
  'bucket-invalid': 'The bucket holds sync data this version can’t read.',
  'bucket-too-new': 'The bucket was set up by a newer Claudescope. Update this one.',
  s3: 'The storage provider refused the request.',
  'local-io': 'Could not write the sync files in the state dir.',
  'invalid-projects': 'The project list was rejected.',
  'invalid-id': 'Unknown machine id.',
  'local-machine': 'This machine can’t be forgotten.',
  'download-on': 'Turn download off and save before deleting downloaded data.',
  'download-forced-by-env': 'Download is forced on by $CLAUDESCOPE_SYNC_DOWNLOAD.',
  'mirror-busy': 'A pull or forget is running. Try again in a moment.',
  'purge-incomplete': 'Some uploads were still in the bucket after the purge. Run it again.',
  'purge-failed': 'The purge failed; see the server log. Run it again to finish it.',
  'purge-running': 'A purge is running. Change projects once it ends.',
};

const MISSING_LABEL: Record<SyncMissing, string> = {
  endpoint: 'endpoint',
  bucket: 'bucket',
  accessKeyId: 'access key ID',
  secretAccessKey: 'secret access key',
  passphrase: 'passphrase',
};

/** The server's floor for a new bucket's passphrase (`MIN_NEW_PASSPHRASE_CHARS`). */
const MIN_NEW_PASSPHRASE_CHARS = 12;
/** How long a Push now / Pull now is watched for its outcome. */
const WATCH_MS = 120_000;
const POLL_ACTIVE_MS = 2_000;
const POLL_IDLE_MS = 15_000;

type Section = 'run' | 'secret' | 'passphrase' | 'projects' | 'purge' | 'machines' | 'mirror';
type Notice = { section: Section; text: string; error: boolean };
type Direction = 'push' | 'pull';
type ProjectRow = { cwd: string; name: string; sessions: number; lastActive?: string };

function isApiErrorCode(v: unknown): v is SyncApiErrorCode {
  return typeof v === 'string' && Object.hasOwn(API_ERROR_TEXT, v);
}

function syncErrorText(e: SyncError): string {
  return e.s3Code ? `${e.message} (${e.s3Code}${e.httpStatus ? `, HTTP ${e.httpStatus}` : ''})` : e.message;
}

/** The fixed message for a failed `/api/sync` call, plus its error code. */
function describeFailure(err: unknown): { code?: SyncApiErrorCode; text: string } {
  if (err instanceof ApiError) {
    try {
      const body = JSON.parse(err.body) as Partial<SyncApiError>;
      if (isApiErrorCode(body.error)) {
        let text = API_ERROR_TEXT[body.error];
        if (body.error === 's3' && body.syncError) text = syncErrorText(body.syncError);
        if (body.error === 'not-configured' && body.missing?.length) {
          text = `${text} Missing: ${body.missing.map((m) => MISSING_LABEL[m]).join(', ')}.`;
        }
        return { code: body.error, text };
      }
    } catch {
      // Not a sync error body: fall through to the status line.
    }
    return { text: `Request failed (HTTP ${err.status}).` };
  }
  return { text: 'Request failed: the server could not be reached.' };
}

/** Marks a direction's latest outcome, so a watch can tell when a run has ended. */
function outcomeMark(sync: SyncResponse, dir: Direction): string {
  const s = sync.status;
  return dir === 'push'
    ? `${s.lastPush?.at ?? ''}|${s.lastPushError?.at ?? ''}`
    : `${s.lastPull?.at ?? ''}|${s.lastPullError?.at ?? ''}`;
}

function NoticeLine({ notice, section }: { notice: Notice | null; section: Section }) {
  if (!notice || notice.section !== section) return null;
  return (
    <span
      className={notice.error ? 'tv-settings__hint tv-settings__hint--error' : 'tv-settings__hint'}
      role={notice.error ? 'alert' : 'status'}
    >
      {notice.text}
    </span>
  );
}

export interface SyncTabProps {
  /** The registry settings of group `sync`. */
  rows: EditableSetting[];
  draft: Record<string, SettingValue>;
  fieldErrors: Record<string, string>;
  dirtyKeys: ReadonlySet<string>;
  onChange: (key: string, value: SettingValue) => void;
  baselineOf: (s: EditableSetting) => SettingValue;
  /** Bumped after every settings save, so the tab refetches its status. */
  settingsRevision: number;
}

export function SyncTab({
  rows,
  draft,
  fieldErrors,
  dirtyKeys,
  onChange,
  baselineOf,
  settingsRevision,
}: SyncTabProps) {
  const [sync, setSync] = useState<SyncResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [machines, setMachines] = useState<MachineInfo[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[] | null>(null);
  const [projectsFailed, setProjectsFailed] = useState(false);

  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [watch, setWatch] = useState<{ dir: Direction; mark: string; until: number } | null>(null);

  const [secret, setSecret] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [createStep, setCreateStep] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [projectFilter, setProjectFilter] = useState('');
  const [uploadedOnly, setUploadedOnly] = useState(false);

  // Every fetch and mutation takes a ticket; only a result newer than the last
  // one applied lands, so a poll started before an action can't revert it.
  const ticketRef = useRef(0);
  const appliedRef = useRef(0);
  const busyRef = useRef(false);

  const apply = useCallback((ticket: number, res: SyncResponse) => {
    if (ticket <= appliedRef.current) return;
    appliedRef.current = ticket;
    setSync(res);
    setLoadError(null);
  }, []);

  const refresh = useCallback(async () => {
    if (busyRef.current) return; // the mutation's own response is fresher
    const ticket = ++ticketRef.current;
    try {
      apply(ticket, await api.getSync());
    } catch (err) {
      if (ticket > appliedRef.current) setLoadError(describeFailure(err).text);
    }
  }, [apply]);

  /** Run one mutation: applies its response, or shows its fixed error text. */
  const mutate = useCallback(
    async (
      name: string,
      section: Section,
      call: () => Promise<SyncResponse | null>,
      done?: string,
    ): Promise<{ ok: true } | { ok: false; code?: SyncApiErrorCode }> => {
      busyRef.current = true;
      setBusy(name);
      setNotice(null);
      const ticket = ++ticketRef.current;
      try {
        const res = await call();
        if (res) apply(ticket, res);
        if (done) setNotice({ section, text: done, error: false });
        return { ok: true };
      } catch (err) {
        const failure = describeFailure(err);
        setNotice({ section, text: failure.text, error: true });
        return { ok: false, code: failure.code };
      } finally {
        busyRef.current = false;
        setBusy(null);
      }
    },
    [apply],
  );

  useEffect(() => {
    void refresh();
  }, [refresh, settingsRevision]);

  useEffect(() => {
    const controller = new AbortController();
    api
      .listMachines(controller.signal)
      .then(setMachines)
      .catch(() => {});
    api
      .listProjects(controller.signal)
      .then(setProjects)
      .catch(() => {
        if (controller.signal.aborted) return;
        setProjects([]);
        setProjectsFailed(true);
      });
    return () => controller.abort();
  }, []);

  const running = sync ? sync.status.running.push || sync.status.running.pull || sync.status.running.purge : false;
  const active = running || watch !== null;

  // Self-rescheduling, so a failed or skipped poll never ends the loop; a
  // hidden tab idles until visibilitychange (the StatusProvider pattern).
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let inFlight = false;
    const delay = active ? POLL_ACTIVE_MS : POLL_IDLE_MS;
    const tick = async () => {
      if (document.hidden) return;
      inFlight = true;
      await refresh();
      inFlight = false;
      if (!cancelled) timer = window.setTimeout(() => void tick(), delay);
    };
    const onVisibility = () => {
      if (!document.hidden && !inFlight) {
        window.clearTimeout(timer);
        void tick();
      }
    };
    timer = window.setTimeout(() => void tick(), delay);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh, active]);

  useEffect(() => {
    if (!watch || !sync) return;
    if (outcomeMark(sync, watch.dir) !== watch.mark) setWatch(null);
  }, [sync, watch]);

  // Ends a watch whose polls keep failing, so the fast cadence can't run forever.
  useEffect(() => {
    if (!watch) return;
    const t = window.setTimeout(() => setWatch(null), Math.max(0, watch.until - Date.now()));
    return () => window.clearTimeout(t);
  }, [watch]);

  const row = useCallback((key: string) => rows.find((r) => r.key === key), [rows]);
  const renderRow = (key: string) => {
    const s = row(key);
    if (!s) return null;
    return (
      <SettingRow
        key={s.key}
        setting={s}
        value={draft[s.key] ?? baselineOf(s)}
        error={fieldErrors[s.key]}
        dirty={dirtyKeys.has(s.key)}
        onChange={(v) => onChange(s.key, v)}
      />
    );
  };

  const syncDirty = rows.some((r) => dirtyKeys.has(r.key));
  const machineName = useMemo(() => {
    const names = new Map(machines.map((m) => [m.id, m.name]));
    for (const f of sync?.forgotten ?? []) if (f.name) names.set(f.id, f.name);
    return (id: string) => names.get(id) ?? id.slice(0, 8);
  }, [machines, sync]);

  /** Projects with sessions from this machine: only those have anything to upload. */
  const localProjects = useMemo(() => {
    if (!projects || !sync) return [];
    const list: ProjectRow[] = [];
    for (const p of projects) {
      const local = p.machines.find((m) => m.machineId === sync.machineId);
      if (p.machines.length > 0 && !local?.sessionCount) continue;
      list.push({
        cwd: p.cwd,
        name: p.displayName,
        sessions: local?.sessionCount ?? p.sessionCount,
        lastActive: p.lastActive,
      });
    }
    return list;
  }, [projects, sync]);

  if (!sync) {
    return (
      <div id="panel-sync" role="tabpanel" aria-labelledby="tab-sync" className="tv-settings__panel tv-sync">
        {loadError ? (
          <ErrorBox title="Failed to load sync status" error={loadError} onRetry={() => void refresh()} />
        ) : (
          <Spinner label="Loading sync…" />
        )}
      </div>
    );
  }

  const { status } = sync;
  const backendMissing = sync.missing.filter((m) => m !== 'passphrase');
  const ready = sync.missing.length === 0;
  const runBlocked = !ready || syncDirty || busy !== null;
  const downloadRow = row('syncDownload');
  const downloadForced = downloadRow?.source === 'env' && downloadRow.effective === true;

  // The tab that started a purge never polls during it, so its own request counts too.
  const purging = busy === 'purge' || status.running.purge;
  const chip = purging
    ? { cls: 'indexing', label: 'PURGING' }
    : running
      ? { cls: 'indexing', label: status.running.push ? 'PUSHING' : 'PULLING' }
      : ready
        ? { cls: 'watching', label: 'READY' }
        : { cls: 'paused', label: 'NOT CONFIGURED' };

  const startRun = async (dir: Direction) => {
    const mark = outcomeMark(sync, dir);
    const result = await mutate(dir, 'run', async () => {
      await (dir === 'push' ? api.syncPush() : api.syncPull());
      return null;
    });
    if (result.ok) {
      setWatch({ dir, mark, until: Date.now() + WATCH_MS });
      void refresh();
    }
  };

  const saveSecret = async (value: string | null) => {
    await mutate(
      'secret',
      'secret',
      () => api.setSyncCredentials({ secretAccessKey: value }),
      value === null ? 'Secret cleared.' : 'Secret saved.',
    );
    setSecret('');
  };

  const clearPassphrase = () => {
    setPassphrase('');
    setConfirmPassphrase('');
    setCreateStep(false);
  };

  const unlock = async (create: boolean) => {
    const result = await mutate(
      'passphrase',
      'passphrase',
      () => api.setupSyncPassphrase(create ? { passphrase, create: true } : { passphrase }),
      create
        ? 'Bucket initialised. Keys saved for this bucket.'
        : 'Bucket unlocked. Keys saved for this bucket.',
    );
    if (result.ok) clearPassphrase();
    else if (!create && result.code === 'not-initialized') {
      // The server checks the length only with `create`, so a short passphrase
      // would open a confirm step that can only fail.
      if (passphrase.trim() === '' || [...passphrase].length < MIN_NEW_PASSPHRASE_CHARS) {
        setNotice({
          section: 'passphrase',
          text: `${API_ERROR_TEXT['not-initialized']} ${API_ERROR_TEXT['invalid-passphrase']}`,
          error: true,
        });
      } else {
        setNotice(null);
        setCreateStep(true);
      }
    }
  };

  const toggleProject = (cwd: string, on: boolean) => {
    const next = on ? [...sync.projects, cwd] : sync.projects.filter((p) => p !== cwd);
    void mutate('projects', 'projects', () => api.setSyncProjects({ projects: next }));
  };

  const purgeUploads = async () => {
    let purged = '';
    const outcome = await mutate('purge', 'purge', async () => {
      const res = await api.purgeSyncUploads();
      purged = `Uploads purged: ${res.purged.objectsDeleted} object${res.purged.objectsDeleted === 1 ? '' : 's'}, ${formatBytes(res.purged.bytesDeleted)}. Every project is off.`;
      return res;
    });
    if (purged) setNotice({ section: 'purge', text: purged, error: false });
    // A failed purge has still switched every project off.
    if (!outcome.ok) void refresh();
    setPurgeOpen(false);
  };

  const deleteMirror = async () => {
    await mutate('mirror', 'mirror', () => api.deleteSyncMirror(), 'Downloaded data deleted.');
    setDeleteOpen(false);
  };

  const opted = new Set(sync.projects);
  const filter = projectFilter.trim().toLowerCase();
  const matches = (name: string, cwd: string) =>
    !filter || name.toLowerCase().includes(filter) || cwd.toLowerCase().includes(filter);
  const knownCwds = new Set(localProjects.map((p) => p.cwd));
  const orphanCount = sync.projects.filter((cwd) => !knownCwds.has(cwd)).length;
  // An opted cwd with no project here (moved, renamed, pruned) stays listed so it can be unticked.
  const optedRows = [
    ...localProjects.filter((p) => opted.has(p.cwd)),
    ...sync.projects
      .filter((cwd) => !knownCwds.has(cwd))
      .map((cwd): ProjectRow => ({ cwd, name: cwd, sessions: 0 })),
  ]
    .filter((p) => matches(p.name, p.cwd))
    .sort((a, b) => a.name.localeCompare(b.name));
  const restAll = localProjects.filter((p) => !opted.has(p.cwd));
  const restRows = uploadedOnly
    ? []
    : restAll
        .filter((p) => matches(p.name, p.cwd))
        .sort((a, b) => (b.lastActive ?? '').localeCompare(a.lastActive ?? ''));
  const forgottenIds = new Set(sync.forgotten.map((f) => f.id));
  const pulledMachines = (status.lastPull?.machines ?? []).filter((m) => !forgottenIds.has(m.machineId));

  const steps: { label: string; done: boolean }[] = [
    { label: 'Storage backend', done: !backendMissing.some((m) => m !== 'secretAccessKey') },
    { label: 'Secret access key', done: sync.secretSet },
    { label: 'Passphrase', done: sync.keysSet },
    { label: 'Opt in projects to upload', done: sync.projects.length > 0 },
  ];
  const firstOpen = steps.findIndex((s) => !s.done);

  const projectRow = (p: ProjectRow) => (
    <li key={p.cwd} className="tv-sync__project">
      <label className="tv-settings__toggle">
        <input
          type="checkbox"
          checked={opted.has(p.cwd)}
          disabled={busy !== null}
          onChange={(e) => toggleProject(p.cwd, e.target.checked)}
        />
        <span className="tv-sync__project-name">{p.name}</span>
      </label>
      <code className="tv-mono tv-sync__path" title={p.cwd}>
        {p.name === p.cwd ? '' : p.cwd}
      </code>
      <span className="tv-settings__hint">
        {knownCwds.has(p.cwd)
          ? `${p.sessions} session${p.sessions === 1 ? '' : 's'}` +
            (p.lastActive ? ` · ${timeAgo(p.lastActive)}` : '')
          : projectsFailed
            ? ''
            : 'no sessions indexed here'}
      </span>
    </li>
  );

  return (
    <div id="panel-sync" role="tabpanel" aria-labelledby="tab-sync" className="tv-settings__panel tv-sync">
      {/* ---- Status + actions --------------------------------------------- */}
      <section className="tv-settings__section">
        <div className="tv-settings__section-head">
          <div>
            <h2 className="tv-settings__section-title">Cross-machine Sync</h2>
            <p className="tv-settings__desc">
              Uploads the projects you opt in, encrypted with your passphrase, to an S3-compatible
              bucket. With download on, other machines’ uploads appear here as their own sessions.
            </p>
          </div>
          <span className={`tv-settings__chip tv-settings__chip--${chip.cls}`}>
            <span className="tv-settings__chip-dot" aria-hidden="true" />
            {chip.label}
          </span>
        </div>

        {!ready ? (
          <ol className="tv-sync__steps">
            {steps.map((step, i) => (
              <li
                key={step.label}
                className={step.done ? 'is-done' : i === firstOpen ? 'is-next' : undefined}
              >
                <span className="tv-sync__step-mark" aria-hidden="true">
                  {step.done ? <Check size={12} /> : i + 1}
                </span>
                {step.label}
                {step.done ? <span className="tv-visually-hidden"> (done)</span> : null}
              </li>
            ))}
          </ol>
        ) : null}

        <div className="tv-sync__run">
          <div className="tv-sync__run-tiles">
            <button
              type="button"
              className={
                busy === 'push' || status.running.push ? 'tv-settings__tile is-busy' : 'tv-settings__tile'
              }
              disabled={runBlocked || status.running.push}
              onClick={() => void startRun('push')}
            >
              <Upload size={20} aria-hidden="true" />
              <span>{status.running.push ? 'Pushing…' : 'Push now'}</span>
            </button>
            <button
              type="button"
              className={
                busy === 'pull' || status.running.pull ? 'tv-settings__tile is-busy' : 'tv-settings__tile'
              }
              disabled={runBlocked || !sync.download || status.running.pull}
              onClick={() => void startRun('pull')}
            >
              <Download size={20} aria-hidden="true" />
              <span>{status.running.pull ? 'Pulling…' : 'Pull now'}</span>
            </button>
          </div>
          <div className="tv-sync__stats">
            <div className="tv-sync__stat">
              <span className="tv-settings__label">Last push</span>
              <span className="tv-sync__stat-value">
                {status.lastPush ? timeAgo(status.lastPush.at) : 'never'}
              </span>
              {status.lastPush ? (
                <span className="tv-settings__hint">
                  {status.lastPush.outcome} · {status.lastPush.filesUploaded} files ·{' '}
                  {formatBytes(status.lastPush.bytesUploaded)}
                  {status.lastPush.skippedFiles > 0 ? ` · ${status.lastPush.skippedFiles} skipped` : ''}
                </span>
              ) : null}
            </div>
            <div className="tv-sync__stat">
              <span className="tv-settings__label">Last pull</span>
              <span className="tv-sync__stat-value">
                {status.lastPull ? timeAgo(status.lastPull.at) : 'never'}
              </span>
              {status.lastPull ? (
                <span className="tv-settings__hint">
                  {status.lastPull.machines.length} machine
                  {status.lastPull.machines.length === 1 ? '' : 's'} ·{' '}
                  {status.lastPull.filesWritten} files · {formatBytes(status.lastPull.bytesDownloaded)}
                </span>
              ) : null}
            </div>
            <div className="tv-sync__stat">
              <span className="tv-settings__label">Bucket size</span>
              <span className="tv-sync__stat-value">≈ {formatBytes(status.bucketBytes)}</span>
              <span className="tv-settings__hint">this machine + last pulled</span>
            </div>
          </div>
        </div>
        <div className="tv-settings__hints">
          {status.lastPushError ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Last push error {timeAgo(status.lastPushError.at)}: {syncErrorText(status.lastPushError)}
            </span>
          ) : null}
          {status.lastPullError ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Last pull error {timeAgo(status.lastPullError.at)}: {syncErrorText(status.lastPullError)}
            </span>
          ) : null}
          {loadError ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Status may be out of date: {loadError}
            </span>
          ) : null}
          {!ready ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Needs: {sync.missing.map((m) => MISSING_LABEL[m]).join(', ')}.
            </span>
          ) : syncDirty ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Save changes first: sync settings have unsaved edits.
            </span>
          ) : !sync.download ? (
            <span className="tv-settings__hint">Pull needs download on.</span>
          ) : null}
          <NoticeLine notice={notice} section="run" />
        </div>
      </section>

      {/* ---- Backend | Passphrase ------------------------------------------ */}
      <div className="tv-settings__grid2">
        <section className="tv-card tv-settings__card">
          <h2 className="tv-settings__card-title">Storage Backend</h2>
          <p className="tv-settings__desc">Any S3-compatible bucket: Cloudflare R2, AWS S3, MinIO.</p>
          <div>
            {renderRow('syncEndpoint')}
            <div className="tv-settings__grid2 tv-settings__grid2--tight">
              {renderRow('syncBucket')}
              {renderRow('syncRegion')}
            </div>
            {renderRow('syncAccessKeyId')}
          </div>
          <div className="tv-settings__row tv-sync__divided">
            <div className="tv-settings__row-head">
              <label className="tv-settings__label" htmlFor="tv-sync-secret">
                Secret access key
              </label>
              <span
                className={
                  sync.secretSet
                    ? 'tv-settings__badge tv-settings__badge--ok'
                    : 'tv-settings__badge tv-settings__badge--default'
                }
              >
                {sync.secretSet ? 'set' : 'not set'}
              </span>
            </div>
            <div className="tv-sync__inline">
              <input
                id="tv-sync-secret"
                type="password"
                autoComplete="new-password"
                className="tv-settings__input tv-mono"
                placeholder={sync.secretSet ? 'Enter a new secret to replace it' : ''}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
              <button
                type="button"
                className="tv-btn tv-btn--secondary"
                disabled={secret.trim() === '' || busy !== null}
                onClick={() => void saveSecret(secret.trim())}
              >
                Save
              </button>
              {sync.secretSet ? (
                <button
                  type="button"
                  className="tv-btn tv-btn--secondary"
                  disabled={busy !== null}
                  onClick={() => void saveSecret(null)}
                >
                  Clear
                </button>
              ) : null}
            </div>
            <div className="tv-settings__hints">
              <NoticeLine notice={notice} section="secret" />
              <span className="tv-settings__hint">
                Saved at once, owner-only in the state dir; never sent back to the browser.{' '}
                <code className="tv-mono">$CLAUDESCOPE_SYNC_SECRET_ACCESS_KEY</code> overrides it.
              </span>
            </div>
          </div>
        </section>

        <section className="tv-card tv-settings__card">
          <div className="tv-settings__card-head">
            <h2 className="tv-settings__card-title">Encryption Passphrase</h2>
            <span
              className={
                sync.keysSet
                  ? 'tv-settings__badge tv-settings__badge--ok'
                  : 'tv-settings__badge tv-settings__badge--default'
              }
            >
              {sync.keysSet ? 'unlocked' : 'locked'}
            </span>
          </div>
          <p className="tv-settings__desc">
            Every machine on this bucket uses the same passphrase. Only keys derived from it are
            stored here; the passphrase itself is never saved.
          </p>
          <div className="tv-sync__warning" role="note">
            <strong>No recovery.</strong> Lose the passphrase and nothing in the bucket can be
            decrypted, by you or anyone else. Keep it in a password manager.
          </div>
          <div className="tv-settings__row">
            <label className="tv-settings__label" htmlFor="tv-sync-passphrase">
              {sync.keysSet ? 'Enter again (new bucket or reset)' : 'Passphrase'}
            </label>
            {createStep ? (
              <>
                <input
                  id="tv-sync-passphrase"
                  type="password"
                  autoComplete="new-password"
                  className="tv-settings__input tv-mono"
                  value={passphrase}
                  disabled
                />
                <p className="tv-settings__desc">
                  This bucket has no sync data yet. Initialising it sets this passphrase for every
                  machine that syncs through it. Type it again to confirm.
                </p>
                <label className="tv-settings__label" htmlFor="tv-sync-passphrase-confirm">
                  Confirm passphrase
                </label>
                <input
                  id="tv-sync-passphrase-confirm"
                  type="password"
                  autoComplete="new-password"
                  className="tv-settings__input tv-mono"
                  value={confirmPassphrase}
                  onChange={(e) => setConfirmPassphrase(e.target.value)}
                />
                <div className="tv-sync__inline">
                  <button
                    type="button"
                    className="tv-btn tv-btn--primary"
                    disabled={confirmPassphrase !== passphrase || busy !== null || syncDirty}
                    onClick={() => void unlock(true)}
                  >
                    {busy === 'passphrase' ? 'Initialising…' : 'Initialise bucket'}
                  </button>
                  <button
                    type="button"
                    className="tv-btn tv-btn--secondary"
                    disabled={busy !== null}
                    onClick={clearPassphrase}
                  >
                    Cancel
                  </button>
                </div>
              </>
            ) : (
              <div className="tv-sync__inline">
                <input
                  id="tv-sync-passphrase"
                  type="password"
                  autoComplete="new-password"
                  className="tv-settings__input tv-mono"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                />
                <button
                  type="button"
                  className="tv-btn tv-btn--primary"
                  disabled={passphrase === '' || backendMissing.length > 0 || busy !== null || syncDirty}
                  onClick={() => void unlock(false)}
                >
                  {busy === 'passphrase' ? 'Checking…' : 'Unlock bucket'}
                </button>
              </div>
            )}
            <div className="tv-settings__hints">
              <NoticeLine notice={notice} section="passphrase" />
              {backendMissing.length > 0 ? (
                <span className="tv-settings__hint">Set up the storage backend and secret first.</span>
              ) : syncDirty ? (
                <span className="tv-settings__hint tv-settings__hint--warn">
                  Save changes first: sync settings have unsaved edits.
                </span>
              ) : (
                <span className="tv-settings__hint">
                  A new bucket needs at least 12 characters. Deriving the keys takes a few seconds.
                </span>
              )}
            </div>
          </div>
        </section>
      </div>

      {/* ---- This machine | Schedule --------------------------------------- */}
      <div className="tv-settings__grid2">
        <section className="tv-card tv-settings__card">
          <h2 className="tv-settings__card-title">This Machine</h2>
          <div>
            {renderRow('machineName')}
            <span className="tv-settings__hint">
              Other machines show this machine’s sessions under this name. ID{' '}
              <code className="tv-mono">{sync.machineId}</code>
            </span>
          </div>
        </section>

        <section className="tv-card tv-settings__card">
          <h2 className="tv-settings__card-title">Schedule</h2>
          <div>
            {renderRow('syncPushIntervalMs')}
            {renderRow('syncPullIntervalMs')}
          </div>
          <span className="tv-settings__hint">
            0 turns a timer off; otherwise at least 60000. Each push writes to the bucket, so short
            intervals spend the provider’s write quota.
          </span>
        </section>
      </div>

      {/* ---- Upload list -------------------------------------------------- */}
      <section className="tv-card tv-settings__card">
        <div className="tv-settings__card-head">
          <h2 className="tv-settings__card-title">Projects to Upload</h2>
          <span className="tv-settings__meta">
            {projects === null || projectsFailed
              ? `${sync.projects.length} uploaded`
              : `${sync.projects.length} of ${localProjects.length + orphanCount} uploaded`}{' '}
            · changes save at once
          </span>
        </div>
        <p className="tv-settings__desc">
          Nothing uploads until you opt a project in. Only this machine’s sessions of a project are
          uploaded.
        </p>
        <div className="tv-sync__filters">
          <SearchField
            value={projectFilter}
            onChange={setProjectFilter}
            placeholder="Filter by name or path"
            className="tv-field--grow"
          />
          <label className="tv-settings__toggle">
            <input
              type="checkbox"
              checked={uploadedOnly}
              onChange={(e) => setUploadedOnly(e.target.checked)}
            />
            <span className="tv-settings__toggle-text">Show uploaded only</span>
          </label>
        </div>
        <NoticeLine notice={notice} section="projects" />
        {projectsFailed ? (
          <span className="tv-settings__hint tv-settings__hint--error" role="alert">
            Could not load the project list. Reload the page to try again.
          </span>
        ) : null}
        {projects === null ? (
          <Spinner label="Loading projects…" />
        ) : (
          <div className="tv-sync__scroll">
            {optedRows.length > 0 ? (
              <>
                <div className="tv-sync__group">Uploaded · {optedRows.length}</div>
                <ul className="tv-sync__list">{optedRows.map(projectRow)}</ul>
              </>
            ) : null}
            {restRows.length > 0 ? (
              <>
                <div className="tv-sync__group">
                  Not uploaded · {restRows.length} · most recent first
                </div>
                <ul className="tv-sync__list">{restRows.map(projectRow)}</ul>
              </>
            ) : null}
            {optedRows.length === 0 && restRows.length === 0 ? (
              <p className="tv-sync__empty">
                {localProjects.length === 0
                  ? 'No projects with sessions from this machine yet.'
                  : filter
                    ? 'No project matches the filter.'
                    : 'No project is uploaded yet.'}
              </p>
            ) : null}
          </div>
        )}
        <div className="tv-settings__danger">
          <h3 className="tv-settings__danger-title">Purge my uploads</h3>
          <p className="tv-settings__desc">
            Switches every project off and deletes everything this machine uploaded from the bucket.
            Other machines keep what they already downloaded until they forget this machine.
          </p>
          <button
            type="button"
            className="tv-btn tv-btn--danger"
            disabled={!ready || syncDirty || busy !== null || purging}
            onClick={() => setPurgeOpen(true)}
          >
            {purging ? 'Purging…' : 'Purge my uploads'}
          </button>
          {ready && syncDirty ? (
            <span className="tv-settings__hint tv-settings__hint--warn">
              Save changes first: sync settings have unsaved edits.
            </span>
          ) : null}
          <NoticeLine notice={notice} section="purge" />
        </div>
      </section>

      {/* ---- Download + machines + danger --------------------------------- */}
      <section className="tv-card tv-settings__card">
        <h2 className="tv-settings__card-title">Download</h2>
        <div className="tv-settings__grid2">
          <div className="tv-sync__stack">
            {renderRow('syncDownload')}
            <div className="tv-sync__warning" role="note">
              Downloaded transcripts are decrypted here: they sit in plaintext in the mirror under
              the state dir, the normalize cache and the index, like local sessions.
            </div>
            <span className="tv-settings__label">Machines</span>
            <NoticeLine notice={notice} section="machines" />
            {pulledMachines.length === 0 && sync.forgotten.length === 0 ? (
              <span className="tv-settings__hint">No other machine pulled yet.</span>
            ) : (
              <ul className="tv-sync__machines">
                {pulledMachines.map((m) => (
                  <li key={m.machineId}>
                    <span className="tv-sync__machine-name">{machineName(m.machineId)}</span>
                    <span
                      className={
                        m.status === 'updated'
                          ? 'tv-settings__hint tv-sync__ok'
                          : m.status === 'skipped'
                            ? 'tv-settings__hint tv-settings__hint--warn'
                            : 'tv-settings__hint'
                      }
                    >
                      {m.status}
                      {m.reason ? ` (${m.reason})` : ''}
                    </span>
                    <button
                      type="button"
                      className="tv-btn tv-btn--secondary tv-sync__row-action"
                      aria-label={`Forget ${machineName(m.machineId)}`}
                      disabled={busy !== null}
                      onClick={() =>
                        void mutate(
                          `forget:${m.machineId}`,
                          'machines',
                          () => api.forgetSyncMachine(m.machineId),
                          `${machineName(m.machineId)} forgotten: its downloaded data is being removed.`,
                        )
                      }
                    >
                      Forget
                    </button>
                  </li>
                ))}
                {sync.forgotten.map((f) => (
                  <li key={f.id} className="is-forgotten">
                    <span className="tv-sync__machine-name">{f.name ?? f.id.slice(0, 8)}</span>
                    <span className="tv-settings__hint">forgotten</span>
                    <button
                      type="button"
                      className="tv-btn tv-btn--secondary tv-sync__row-action"
                      aria-label={`Pull ${f.name ?? f.id.slice(0, 8)} again`}
                      disabled={busy !== null}
                      onClick={() =>
                        void mutate(
                          `unforget:${f.id}`,
                          'machines',
                          () => api.unforgetSyncMachine(f.id),
                          `${f.name ?? f.id.slice(0, 8)} is pulled again from the next pull.`,
                        )
                      }
                    >
                      Undo
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="tv-settings__danger tv-sync__danger">
            <h3 className="tv-settings__danger-title">Delete downloaded data</h3>
            <p className="tv-settings__desc">
              Removes every other machine’s mirror and its sessions from the index. The bucket is not
              touched.
            </p>
            <button
              type="button"
              className="tv-btn tv-btn--danger"
              disabled={sync.download || busy !== null}
              onClick={() => setDeleteOpen(true)}
            >
              Delete downloaded data
            </button>
            {sync.download ? (
              <span className="tv-settings__hint tv-settings__hint--warn">
                {downloadForced
                  ? API_ERROR_TEXT['download-forced-by-env']
                  : 'Turn download off and save first, or the next pull brings it back.'}
              </span>
            ) : null}
            <NoticeLine notice={notice} section="mirror" />
          </div>
        </div>
      </section>

      {purgeOpen ? (
        <ConfirmDialog
          title="Purge my uploads?"
          confirmLabel="Purge my uploads"
          danger
          busy={busy === 'purge'}
          onConfirm={() => void purgeUploads()}
          onCancel={() => setPurgeOpen(false)}
        >
          This switches every project off and deletes every object this machine uploaded to the
          bucket. Your sessions on this machine stay. Other machines keep the copies they already
          downloaded until they forget this machine. Opting a project in again uploads it from
          scratch.
        </ConfirmDialog>
      ) : null}

      {deleteOpen ? (
        <ConfirmDialog
          title="Delete downloaded data?"
          confirmLabel="Delete downloaded data"
          danger
          busy={busy === 'mirror'}
          onConfirm={() => void deleteMirror()}
          onCancel={() => setDeleteOpen(false)}
        >
          This removes every other machine’s downloaded transcripts from this machine and drops
          their sessions from the index. Their uploads stay in the bucket; turn download on to fetch
          them again.
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
