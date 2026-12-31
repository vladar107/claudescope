import { useState } from 'react';
import { Link } from 'react-router';
import type { InsightFinding, InsightsResponse } from '@claudescope/shared';
import { insightsToMarkdown } from '@claudescope/shared';
import { api } from '../../api/client.js';
import { useApi } from '../../api/useApi.js';
import { AgentBadge, ErrorBox, Spinner } from '../../components/index.js';
import { CorrectionsSection } from './CorrectionsSection.js';
import { formatCost, formatCount, TIME_ZONE } from './format.js';

export function InsightsView({ from, to }: { from?: string; to?: string }) {
  const sources = useApi(api.sources, []);
  const [picked, setPicked] = useState('');
  const agent = picked || sources.data?.[0]?.id || '';
  const insights = useApi(
    (signal) => api.analyticsInsights({ agent, from, to, timeZone: TIME_ZONE }, signal),
    [agent, from, to],
    { enabled: agent !== '' },
  );
  const error = sources.error ?? insights.error;
  const reload = sources.error ? sources.reload : insights.reload;

  const [copied, setCopied] = useState(false);
  const copy = (data: InsightsResponse) => {
    void navigator.clipboard.writeText(insightsToMarkdown(data)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const data = insights.data;
  const incomplete = data?.detectors.filter((d) => d.note) ?? [];
  const unavailable = data?.detectors.filter((d) => !d.available) ?? [];

  return (
    <div className="tv-digest">
      <div className="tv-digest__bar">
        <div className="tv-segmented tv-segmented--sm" role="group" aria-label="Agent">
          {(sources.data ?? []).map((s) => (
            <button
              key={s.id}
              type="button"
              className={s.id === agent ? 'tv-segmented__btn is-active' : 'tv-segmented__btn'}
              aria-pressed={s.id === agent}
              onClick={() => setPicked(s.id)}
            >
              {s.label}
            </button>
          ))}
        </div>
        {data && (
          <>
            <span className="tv-eff__hint">
              {data.from.slice(0, 10)} → {data.to.slice(0, 10)} · {formatCount(data.sessions)} sessions
            </span>
            <button type="button" className="tv-analytics__clear" onClick={() => copy(data)}>
              {copied ? 'Copied ✓' : 'Copy as Markdown'}
            </button>
          </>
        )}
      </div>

      {error ? (
        <ErrorBox error={error} title="Failed to load insights" onRetry={reload} />
      ) : insights.loading && !data ? (
        <div className="tv-card">
          <Spinner label="Loading…" />
        </div>
      ) : !data ? null : (
        <>
          {data.findings.length === 0 ? (
            <div className="tv-card tv-chart-empty">
              {data.sessions === 0 ? 'No sessions in range.' : 'No findings for this harness in range.'}
            </div>
          ) : (
            <div className="tv-insights">
              {data.findings.map((f, i) => (
                <FindingCard key={`${f.detector}-${i}`} finding={f} />
              ))}
            </div>
          )}
          {incomplete.length > 0 && (
            <section className="tv-card tv-insights__unavailable">
              <h2 className="tv-chart-card__title">Not complete yet</h2>
              <ul className="tv-digest__list">
                {incomplete.map((d) => (
                  <li key={d.detector}>
                    <code>{d.detector}</code> — {d.note}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {unavailable.length > 0 && (
            <section className="tv-card tv-insights__unavailable">
              <h2 className="tv-chart-card__title">
                Not available for <AgentBadge connectorId={data.connectorId} />
              </h2>
              <ul className="tv-digest__list">
                {unavailable.map((d) => (
                  <li key={d.detector}>
                    <code>{d.detector}</code> — {d.reason}
                  </li>
                ))}
              </ul>
            </section>
          )}
          <CorrectionsSection agent={agent} from={from} to={to} />
        </>
      )}
    </div>
  );
}

function FindingCard({ finding: f }: { finding: InsightFinding }) {
  const max = Math.max(1, ...f.weekly.map((w) => w.count));
  const s = f.estimatedSavings;
  return (
    <section className="tv-card tv-insight">
      <div className="tv-insight__head">
        <span className={`tv-insight__severity tv-insight__severity--${f.severity}`}>{f.severity}</span>
        <h2 className="tv-insight__title">{f.title}</h2>
        {f.weekly.some((w) => w.count > 0) && (
          <span className="tv-insight__trend" title={f.weekly.map((w) => `${w.week}: ${w.count}`).join('\n')}>
            {f.weekly.map((w) => (
              <span key={w.week} className="tv-insight__bar" style={{ height: `${Math.max(2, (w.count / max) * 18)}px` }} />
            ))}
          </span>
        )}
      </div>
      <p className="tv-insight__text">{f.detail}</p>
      <p className="tv-insight__text">
        <strong>Consider:</strong> {f.suggestion}
      </p>
      {s && (
        <p className="tv-insight__meta">
          Estimated saving: {[s.costUsd !== undefined ? formatCost(s.costUsd) : null, s.tokens !== undefined ? `${formatCount(s.tokens)} tokens` : null]
            .filter(Boolean)
            .join(', ')}{' '}
          — {s.basis}
        </p>
      )}
      {f.subjects && f.subjects.length > 0 && <p className="tv-insight__meta">{f.subjects.join(', ')}</p>}
      {f.targets.length > 0 && (
        <p className="tv-insight__meta">
          Change in:{' '}
          {f.targets.map((t, i) => (
            <span key={`${t.scope}-${t.path}-${i}`}>
              {i > 0 && ', '}
              <code>{t.path}</code>
              {t.note ? ` (${t.note})` : ''}
              {t.scope === 'project' ? ' in the repo' : ''}
            </span>
          ))}
        </p>
      )}
      {f.evidence.length > 0 && (
        <ul className="tv-digest__list">
          {f.evidence.map((e) => (
            <li key={`${e.sessionId}-${e.uuid ?? ''}-${e.detail ?? ''}`}>
              <Link
                to={`/sessions/${encodeURIComponent(e.sessionId)}${e.uuid ? `#${encodeURIComponent(e.uuid)}` : ''}`}
                className="tv-insight__link"
              >
                {e.title || e.sessionId}
              </Link>
              {e.ts ? ` · ${e.ts.slice(0, 10)}` : ''}
              {e.detail ? ` · ${e.detail}` : ''}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
