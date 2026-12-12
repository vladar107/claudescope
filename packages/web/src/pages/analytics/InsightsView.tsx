/**
 * Per-harness insights (Analytics → Insights): ranked findings for ONE agent
 * over the page's date range (default: the last 30 days), each with its
 * evidence linked into the session, a weekly trend, and the config file the
 * change belongs in. "Copy as Markdown" emits the exact report
 * `claudescope insights` prints (shared renderer).
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { InsightFinding, InsightsResponse, SourcesResponse } from '@claudescope/shared';
import { insightsToMarkdown } from '@claudescope/shared';
import { api } from '../../api/client.js';
import { AgentBadge, ErrorBox, Spinner } from '../../components/index.js';
import { formatCost, formatCount, TIME_ZONE } from './format.js';

export function InsightsView({ from, to }: { from?: string; to?: string }) {
  const [sources, setSources] = useState<SourcesResponse>([]);
  const [agent, setAgent] = useState('');
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{ data: InsightsResponse | null; loading: boolean; error: unknown }>({
    data: null,
    loading: true,
    error: null,
  });

  useEffect(() => {
    const ctrl = new AbortController();
    api
      .sources(ctrl.signal)
      .then((list) => {
        setSources(list);
        setAgent((a) => a || list[0]?.id || '');
      })
      .catch((error) => {
        if (!ctrl.signal.aborted) setState({ data: null, loading: false, error });
      });
    return () => ctrl.abort();
  }, []);

  useEffect(() => {
    if (!agent) return;
    const ctrl = new AbortController();
    setState((s) => ({ ...s, loading: true, error: null }));
    api
      .analyticsInsights({ agent, from, to, timeZone: TIME_ZONE }, ctrl.signal)
      .then((data) => setState({ data, loading: false, error: null }))
      .catch((error) => {
        if (!ctrl.signal.aborted) setState({ data: null, loading: false, error });
      });
    return () => ctrl.abort();
  }, [agent, from, to, retry]);

  const [copied, setCopied] = useState(false);
  const copy = (data: InsightsResponse) => {
    void navigator.clipboard.writeText(insightsToMarkdown(data)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const data = state.data;
  const unavailable = data?.detectors.filter((d) => !d.available) ?? [];

  return (
    <div className="tv-digest">
      <div className="tv-digest__bar">
        <div className="tv-segmented tv-segmented--sm" role="group" aria-label="Agent">
          {sources.map((s) => (
            <button
              key={s.id}
              type="button"
              className={s.id === agent ? 'tv-segmented__btn is-active' : 'tv-segmented__btn'}
              aria-pressed={s.id === agent}
              onClick={() => setAgent(s.id)}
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

      {state.error ? (
        <ErrorBox error={state.error} title="Failed to load insights" onRetry={() => setRetry((n) => n + 1)} />
      ) : state.loading && !data ? (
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
            <li key={`${e.sessionId}-${e.uuid ?? ''}`}>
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
