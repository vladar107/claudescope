import { useMemo, useState } from 'react';
import type { AnalyticsGroupBy, SessionEfficiencySort, SortDir } from '@claudescope/shared';
import { api } from '../../api/client.js';
import { useApi } from '../../api/useApi.js';
import { ErrorBox, Spinner } from '../../components/index.js';
import { AgentsView } from './AgentsView.js';
import { DigestView } from './DigestView.js';
import { InsightsView } from './InsightsView.js';
import { OverviewView } from './OverviewView.js';
import { SessionsView } from './SessionsView.js';
import type { BreakdownMetric, BreakdownSort } from './BreakdownChart.js';
import { TIME_ZONE, todayInTimeZone } from './format.js';
import './analytics.css';

const GROUP_OPTIONS: { value: AnalyticsGroupBy; label: string }[] = [
  { value: 'project', label: 'By project' },
  { value: 'agent', label: 'By agent' },
  { value: 'model', label: 'By model' },
  { value: 'day', label: 'By day' },
];

export function AnalyticsPage() {
  const [groupBy, setGroupBy] = useState<AnalyticsGroupBy>('project');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [showCache, setShowCache] = useState(false);
  const [view, setView] = useState<'overview' | 'efficiency' | 'digest' | 'insights'>('overview');
  const [grain, setGrain] = useState<'agents' | 'sessions'>('agents');
  const [effSort, setEffSort] = useState<SessionEfficiencySort>('cost');
  const [effDir, setEffDir] = useState<SortDir>('desc');
  const [effProject, setEffProject] = useState('');
  const [metric, setMetric] = useState<BreakdownMetric>('tokens');
  const [sortBy, setSortBy] = useState<BreakdownSort>('tokens');

  const range = useMemo(() => {
    return { from: from || undefined, to: to || undefined };
  }, [from, to]);

  const dated = { ...range, timeZone: TIME_ZONE };
  const rangeDeps = [range.from, range.to];
  const breakdown = useApi((signal) => api.analytics({ ...dated, groupBy }, signal), [groupBy, ...rangeDeps]);
  // Reloads with the breakdown: a failed series would keep the error box over a breakdown that loaded.
  const series = useApi((signal) => api.analytics({ ...dated, groupBy: 'day' }, signal), [groupBy, ...rangeDeps]);
  const activity = useApi(
    (signal) => api.analyticsActivity({ ...dated, today: todayInTimeZone() }, signal),
    rangeDeps,
    { enabled: view === 'overview' },
  );
  const digest = useApi((signal) => api.analyticsDigest(dated, signal), rangeDeps, { enabled: view === 'digest' });

  const inProject = { ...dated, project: effProject || undefined };
  const projectDeps = [effProject, ...rangeDeps];
  const showsAgents = { enabled: view === 'efficiency' && grain === 'agents' };
  const agents = useApi((signal) => api.analyticsAgents(inProject, signal), projectDeps, showsAgents);
  const tools = useApi((signal) => api.analyticsTools(inProject, signal), projectDeps, showsAgents);
  const skills = useApi((signal) => api.analyticsTools({ ...inProject, kind: 'skill' }, signal), projectDeps, showsAgents);
  const sessions = useApi(
    (signal) => api.sessionEfficiency({ ...inProject, sort: effSort, dir: effDir, limit: 50 }, signal),
    [effSort, effDir, ...projectDeps],
    { enabled: view === 'efficiency' && grain === 'sessions' },
  );

  const projects = useApi(api.listProjects, []);
  const projectsById = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p])), [projects.data]);

  const onEffSort = (key: SessionEfficiencySort) => {
    if (key === effSort) setEffDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else {
      setEffSort(key);
      setEffDir('desc');
    }
  };

  return (
    <div className="tv-analytics">
      <h1 className="tv-page-title">Analytics</h1>

      <div className="tv-analytics__toolbar">
        <div className="tv-analytics__field">
          <span className="tv-analytics__field-label">View</span>
          <div className="tv-segmented" role="group" aria-label="View">
            <button
              type="button"
              className={view === 'overview' ? 'tv-segmented__btn is-active' : 'tv-segmented__btn'}
              aria-pressed={view === 'overview'}
              onClick={() => setView('overview')}
            >
              Overview
            </button>
            <button
              type="button"
              className={view === 'efficiency' ? 'tv-segmented__btn is-active' : 'tv-segmented__btn'}
              aria-pressed={view === 'efficiency'}
              onClick={() => setView('efficiency')}
            >
              Efficiency
            </button>
            <button
              type="button"
              className={view === 'digest' ? 'tv-segmented__btn is-active' : 'tv-segmented__btn'}
              aria-pressed={view === 'digest'}
              onClick={() => setView('digest')}
            >
              Digest
            </button>
            <button
              type="button"
              className={view === 'insights' ? 'tv-segmented__btn is-active' : 'tv-segmented__btn'}
              aria-pressed={view === 'insights'}
              onClick={() => setView('insights')}
            >
              Insights
            </button>
          </div>
        </div>

        {view === 'efficiency' && (
          <div className="tv-analytics__field">
            <span className="tv-analytics__field-label">Grain</span>
            <div className="tv-segmented" role="group" aria-label="Grain">
              <button
                type="button"
                className={grain === 'agents' ? 'tv-segmented__btn is-active' : 'tv-segmented__btn'}
                aria-pressed={grain === 'agents'}
                onClick={() => setGrain('agents')}
              >
                Agents
              </button>
              <button
                type="button"
                className={grain === 'sessions' ? 'tv-segmented__btn is-active' : 'tv-segmented__btn'}
                aria-pressed={grain === 'sessions'}
                onClick={() => setGrain('sessions')}
              >
                Sessions
              </button>
            </div>
          </div>
        )}

        {view === 'efficiency' && (
          <div className="tv-analytics__field">
            <label className="tv-analytics__field-label" htmlFor="tv-eff-project">
              Project
            </label>
            <select
              id="tv-eff-project"
              className="tv-analytics__select"
              value={effProject}
              onChange={(e) => setEffProject(e.target.value)}
            >
              <option value="">All projects</option>
              {[...projectsById.values()]
                .sort((a, b) => a.displayName.localeCompare(b.displayName))
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.displayName}
                  </option>
                ))}
            </select>
          </div>
        )}

        {view === 'overview' && (
          <div className="tv-analytics__field">
            <label className="tv-analytics__field-label" htmlFor="tv-group-by">
              Group by
            </label>
            <select
              id="tv-group-by"
              className="tv-analytics__select"
              value={groupBy}
              onChange={(e) => setGroupBy(e.target.value as AnalyticsGroupBy)}
            >
              {GROUP_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="tv-analytics__dates">
          <div className="tv-analytics__field">
            <label className="tv-analytics__field-label" htmlFor="tv-from">
              From
            </label>
            <input
              id="tv-from"
              type="date"
              className="tv-analytics__date"
              value={from}
              max={to || undefined}
              onChange={(e) => setFrom(e.target.value)}
            />
          </div>

          <div className="tv-analytics__field">
            <label className="tv-analytics__field-label" htmlFor="tv-to">
              To
            </label>
            <input
              id="tv-to"
              type="date"
              className="tv-analytics__date"
              value={to}
              min={from || undefined}
              onChange={(e) => setTo(e.target.value)}
            />
          </div>

          {(from || to) && (
            <button
              type="button"
              className="tv-analytics__clear"
              onClick={() => {
                setFrom('');
                setTo('');
              }}
            >
              Clear dates
            </button>
          )}
        </div>

        {view !== 'digest' && (
          <label className="tv-analytics__toggle">
            <input
              type="checkbox"
              className="tv-switch__input"
              checked={showCache}
              onChange={(e) => setShowCache(e.target.checked)}
            />
            <span className="tv-switch" aria-hidden="true" />
            Show cache
          </label>
        )}
      </div>

      {view === 'efficiency' && grain === 'sessions' ? (
        <SessionsView sessions={sessions} sort={effSort} dir={effDir} onSort={onEffSort} showCache={showCache} />
      ) : view === 'efficiency' ? (
        <AgentsView agents={agents} tools={tools} skills={skills} showCache={showCache} />
      ) : view === 'insights' ? (
        <InsightsView from={range.from} to={range.to} />
      ) : view === 'digest' ? (
        digest.error ? (
          <ErrorBox
            error={digest.error}
            title="Failed to load the digest"
            onRetry={digest.reload}
          />
        ) : digest.loading && !digest.data ? (
          <div className="tv-card">
            <Spinner label="Loading…" />
          </div>
        ) : !digest.data ? (
          <div className="tv-card tv-chart-empty">No data.</div>
        ) : (
          <DigestView
            data={digest.data}
            onRange={(f, t) => {
              setFrom(f);
              setTo(t);
            }}
          />
        )
      ) : (
        <OverviewView
          breakdown={breakdown}
          series={series}
          streak={activity.data?.streak ?? null}
          groupBy={groupBy}
          metric={metric}
          onMetric={setMetric}
          sortBy={sortBy}
          onSortBy={setSortBy}
          showCache={showCache}
          projectsById={projectsById}
        />
      )}
    </div>
  );
}
