import { createContext, useContext, useMemo } from 'react';
import { KeyRound } from 'lucide-react';
import type { SessionSecret, SessionSecretScan, ThreadItem } from '@claudescope/shared';
import { SECRET_LABELS, SECRET_PLACE_LABELS } from '@claudescope/shared';
import { useJumpMenu } from './useJumpMenu.js';

/** By the uuid of the transcript row that holds them. */
export const SecretsContext = createContext<ReadonlyMap<string, SessionSecret[]>>(new Map());

export function useSecretsByRow(secrets: SessionSecret[] | undefined): ReadonlyMap<string, SessionSecret[]> {
  // The page reads its answer again while a session runs. Only another list renders the turns again.
  const key = JSON.stringify(secrets ?? []);
  return useMemo(() => {
    const byRow = new Map<string, SessionSecret[]>();
    for (const secret of JSON.parse(key) as SessionSecret[]) {
      if (!secret.uuid || secret.place === 'other') continue;
      byRow.set(secret.uuid, [...(byRow.get(secret.uuid) ?? []), secret]);
    }
    return byRow;
  }, [key]);
}

const describe = (s: SessionSecret): string => `${SECRET_LABELS[s.kind]} ${s.masked} in ${SECRET_PLACE_LABELS[s.place]}`;

export function SecretMark({ item }: { item: ThreadItem }) {
  const byRow = useContext(SecretsContext);
  const secrets = [item.uuid, ...(item.resultUuids ?? [])].flatMap((uuid) => byRow.get(uuid) ?? []);
  if (secrets.length === 0) return null;
  return (
    <span className="tv-chip tv-chip--secret" title={secrets.map(describe).join('\n')}>
      <KeyRound size={11} aria-hidden="true" /> {secrets.length === 1 ? 'secret' : `${secrets.length} secrets`}
    </span>
  );
}

export function SecretsMenu({ secrets, scan }: { secrets: SessionSecret[]; scan: SessionSecretScan | undefined }) {
  const { open, setOpen, ref } = useJumpMenu();
  if (secrets.length === 0) {
    return scan?.notScanned ? (
      <span className="tv-session__meta-item" title="This session was not checked for secrets yet">
        <KeyRound size={13} aria-hidden="true" /> not scanned yet
      </span>
    ) : null;
  }
  return (
    <details ref={ref} className="tv-subagent-menu tv-secrets-menu" open={open}>
      <summary
        onClick={(e) => {
          e.preventDefault();
          setOpen((o) => !o);
        }}
      >
        <KeyRound size={14} aria-hidden="true" /> Secrets <span className="tv-subagent-menu__count">{secrets.length}</span>
      </summary>
      <ul className="tv-subagent-menu__list">
        {scan?.notScanned ? <li className="tv-secrets-menu__note">Not scanned completely yet.</li> : null}
        {secrets.map((s, i) => {
          const text = (
            <>
              <span className="tv-subagent-menu__type">{SECRET_LABELS[s.kind]}</span>
              <span className="tv-subagent-menu__desc">
                <span className="tv-mono">{s.masked}</span> in {SECRET_PLACE_LABELS[s.place]}
              </span>
            </>
          );
          return (
            <li key={i}>
              {s.uuid && s.place !== 'other' ? (
                <a href={`#${encodeURIComponent(s.uuid)}`} className="tv-subagent-menu__item" onClick={() => setOpen(false)}>
                  {text}
                </a>
              ) : (
                <span className="tv-subagent-menu__item">{text}</span>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
