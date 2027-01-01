import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Trash2 } from 'lucide-react';
import type { SessionMeta } from '@claudescope/shared';
import { api } from '../../api/client.js';
import { ConfirmDialog, ErrorBox } from '../../components';

export function DeleteKept({ meta }: { meta: SessionMeta }) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteKeptSession(meta.id);
      navigate(meta.projectId ? `/projects/${meta.projectId}` : '/', { replace: true });
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="tv-session__action"
        title="Delete this kept session from this machine"
        onClick={() => setOpen(true)}
      >
        <Trash2 size={14} aria-hidden="true" /> Delete
      </button>
      {open ? (
        <ConfirmDialog
          title="Delete this kept session?"
          confirmLabel="Delete session"
          danger
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => setOpen(false)}
        >
          The agent has already deleted its transcript, so this removes the last copy on this machine. It cannot be
          undone. Subagent transcripts that the agent still has are not deleted.
          {error ? <ErrorBox title="Could not delete the session" error={error} /> : null}
        </ConfirmDialog>
      ) : null}
    </>
  );
}
