import { useState } from 'react';
import { Link } from 'react-router';
import type { Correction, CorrectionGroup } from '@claudescope/shared';
import { api } from '../../api/client.js';
import { useApi } from '../../api/useApi.js';
import { ErrorBox, Spinner } from '../../components/index.js';
import { formatCount, TIME_ZONE } from './format.js';

const SHOWN = 5;

export function CorrectionsSection({ agent, from, to }: { agent: string; from?: string; to?: string }) {
  const corrections = useApi(
    (signal) => api.analyticsCorrections({ agent, from, to, timeZone: TIME_ZONE }, signal),
    [agent, from, to],
    { enabled: agent !== '' },
  );
  const data = corrections.data;
  if (corrections.error) {
    return <ErrorBox error={corrections.error} title="Failed to load corrections" onRetry={corrections.reload} />;
  }
  if (!data) return corrections.loading ? <div className="tv-card"><Spinner label="Loading…" /></div> : null;
  const listed = data.groups.reduce((n, g) => n + g.corrections.length, 0);
  return (
    <section className="tv-card tv-insights__unavailable" aria-label="Corrections">
      <h2 className="tv-chart-card__title">Corrections</h2>
      <p className="tv-insight__meta">
        Your messages that open with words such as “I said”, “why did you” or “no, …”, by what the agent did just before. A
        repeated one can become a rule in the instructions or a skill. Some are not corrections, and only English is
        recognised.
        {listed < data.total && ` The newest ${formatCount(listed)} of ${formatCount(data.total)} are listed.`}
      </p>
      {data.groups.length === 0 ? (
        <p className="tv-insight__text">No corrections in range.</p>
      ) : (
        data.groups.map((g) => <Group key={`${agent}-${g.tool ?? ''}`} group={g} />)
      )}
    </section>
  );
}

function Group({ group: g }: { group: CorrectionGroup }) {
  const [all, setAll] = useState(false);
  const shown = all ? g.corrections : g.corrections.slice(0, SHOWN);
  return (
    <div className="tv-correction-group">
      <h3 className="tv-insight__title">
        {g.tool ? <>After <code>{g.tool}</code></> : 'After a reply without a tool call'} · {formatCount(g.corrections.length)}
      </h3>
      <ul className="tv-digest__list">
        {shown.map((c) => (
          <Item key={`${c.sessionId}-${c.uuid ?? c.ts ?? ''}`} correction={c} />
        ))}
      </ul>
      {g.corrections.length > SHOWN && (
        <button type="button" className="tv-analytics__clear" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${formatCount(g.corrections.length)}`}
        </button>
      )}
    </div>
  );
}

function Item({ correction: c }: { correction: Correction }) {
  return (
    <li>
      {c.before.said && <span className="tv-insight__meta tv-correction__said">Agent: {c.before.said}</span>}
      <span className="tv-correction__text">{c.text}</span>
      <span className="tv-insight__meta">
        <Link
          to={`/sessions/${encodeURIComponent(c.sessionId)}${c.uuid ? `#${encodeURIComponent(c.uuid)}` : ''}`}
          className="tv-insight__link"
        >
          {c.title || c.sessionId}
        </Link>
        {c.ts ? ` · ${c.ts.slice(0, 10)}` : ''}
        {c.before.file ? <> · <code>{c.before.file}</code></> : ''}
      </span>
    </li>
  );
}
