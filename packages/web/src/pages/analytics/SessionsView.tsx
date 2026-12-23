import type { SessionEfficiencyResponse, SessionEfficiencySort, SortDir } from '@claudescope/shared';
import type { ApiState } from '../../api/useApi.js';
import { ErrorBox, Spinner } from '../../components/index.js';
import { SessionEfficiencyTable } from './SessionEfficiencyTable.js';

export function SessionsView({
  sessions,
  sort,
  dir,
  onSort,
  showCache,
}: {
  sessions: ApiState<SessionEfficiencyResponse>;
  sort: SessionEfficiencySort;
  dir: SortDir;
  onSort: (key: SessionEfficiencySort) => void;
  showCache: boolean;
}) {
  return sessions.error ? (
    <ErrorBox
      error={sessions.error}
      title="Failed to load session efficiency"
      onRetry={sessions.reload}
    />
  ) : sessions.loading && !sessions.data ? (
    <div className="tv-card">
      <Spinner label="Loading…" />
    </div>
  ) : !sessions.data || sessions.data.rows.length === 0 ? (
    <div className="tv-card tv-chart-empty">No sessions in range.</div>
  ) : (
    <SessionEfficiencyTable
      data={sessions.data}
      sort={sort}
      dir={dir}
      onSortChange={onSort}
      showCache={showCache}
    />
  );
}
