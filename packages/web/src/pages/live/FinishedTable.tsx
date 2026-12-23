import { Link } from 'react-router';
import { type LiveFinished } from '@claudescope/shared';
import { AgentBadge } from '../../components';
import { ago } from './liveFormat.js';
import { costLabel } from './LiveCard.js';

export function FinishedTable({ finished, now }: { finished: LiveFinished[]; now: number }) {
  return (
    <div className="tv-live__section">
      <h2 className="tv-live__h2">
        Finished in the last hour <span className="tv-muted tv-live__count">{finished.length}</span>
      </h2>
      <div className="tv-live__table-wrap">
        <table className="tv-live__table">
          <thead>
            <tr>
              <th>Session</th>
              <th>Agent</th>
              <th>Project</th>
              <th>Last write</th>
              <th>Cost so far</th>
            </tr>
          </thead>
          <tbody>
            {finished.map(({ meta, lastWriteMs, usageGranularity }) => (
              <tr key={meta.id}>
                <td>
                  <Link to={`/sessions/${encodeURIComponent(meta.id)}`} className="tv-live__title">
                    {meta.title || 'Untitled session'}
                  </Link>
                </td>
                <td>
                  <AgentBadge connectorId={meta.connectorId} />
                </td>
                <td className="tv-mono">{meta.projectDisplayName}</td>
                <td className="tv-live__nowrap">{ago(lastWriteMs, now)}</td>
                <td className="tv-live__nowrap">
                  {costLabel(usageGranularity, true, meta.totalCostUsd)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
