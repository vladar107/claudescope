import { useEffect, useState, type ReactNode } from 'react';
import type { KeptLinkFailure, KeptResponse } from '@claudescope/shared';
import { api } from '../../api/client.js';
import { agentLabel, ConfirmDialog } from '../../components';
import { useServerStatus } from '../../status/StatusProvider.js';
import { formatBytes } from '../browse/format.js';
import { plural } from './sync/text.js';

function failureText({ connectorId, reason, files }: KeptLinkFailure): string {
  const agent = agentLabel(connectorId);
  if (files !== undefined) return `${agent}: ${plural(files, 'transcript')} could not be linked (${reason}).`;
  return reason === 'EXDEV'
    ? `${agent}: its sessions are on another disk than Claudescope's folder, so they cannot be kept.`
    : `${agent}: the file system cannot link its sessions, so they cannot be kept (${reason}).`;
}

interface KeptSectionProps {
  /** The rows of the settings. */
  children: ReactNode;
  settingsRevision: number;
}

export function KeptSection({ children, settingsRevision }: KeptSectionProps) {
  const { dataVersion } = useServerStatus();
  const [kept, setKept] = useState<KeptResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [left, setLeft] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api
      .getKept(controller.signal)
      .then((res) => {
        setKept(res);
        setError(null);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(`Could not read the kept sessions: ${String(err)}`);
      });
    return () => controller.abort();
  }, [settingsRevision, dataVersion]);

  const deleteAll = async () => {
    setBusy(true);
    try {
      const res = await api.deleteAllKept();
      setKept(res);
      setLeft(res.sessions);
      setError(null);
    } catch (err) {
      setError(`Could not delete the kept sessions: ${String(err)}`);
    } finally {
      setBusy(false);
      setOpen(false);
    }
  };

  return (
    <section id="kept" className="tv-card tv-settings__card">
      <h2 className="tv-settings__card-title">Deleted sessions</h2>
      <p className="tv-settings__desc">
        Some agents delete old transcripts; Claude Code does so after 30 days. When this is on, Claudescope keeps the
        sessions of every project on this machine, including <strong>sessions that you delete in the agent on
        purpose</strong>. A session takes extra space only once the agent has deleted it. opencode is not supported.
        Turning this off stops keeping new ones; the sessions kept so far stay until you delete them.
      </p>
      {children}
      {kept ? (
        <div className="tv-settings__meta">
          {plural(kept.sessions, 'kept session')} · {formatBytes(kept.usedBytes)} used
          {kept.enabled && kept.waiting > 0 ? ` · ${plural(kept.waiting, 'transcript')} still to link` : ''}
        </div>
      ) : null}
      <div className="tv-settings__hints">
        {(kept?.enabled ? kept.failures : []).map((f) => (
          <span key={`${f.connectorId}:${f.reason}:${f.files ?? ''}`} className="tv-settings__hint tv-settings__hint--warn">
            {failureText(f)}
          </span>
        ))}
        {left > 0 ? (
          <span className="tv-settings__hint tv-settings__hint--warn">
            {plural(left, 'session')} could not be deleted. A transcript can also hold a part of a session that the
            agent still has.
          </span>
        ) : null}
        {error ? <span className="tv-settings__hint tv-settings__hint--error">{error}</span> : null}
      </div>
      {kept && kept.sessions > 0 ? (
        <div>
          <button type="button" className="tv-btn tv-btn--danger" disabled={busy} onClick={() => setOpen(true)}>
            Delete all kept sessions
          </button>
        </div>
      ) : null}
      {open && kept ? (
        <ConfirmDialog
          title="Delete all kept sessions?"
          confirmLabel="Delete all"
          danger
          busy={busy}
          onConfirm={() => void deleteAll()}
          onCancel={() => setOpen(false)}
        >
          This deletes {plural(kept.sessions, 'session')} that the agents have already deleted, and frees up to{' '}
          {formatBytes(kept.usedBytes)}. It cannot be undone. Sessions that the agents still have are not affected.
        </ConfirmDialog>
      ) : null}
    </section>
  );
}
