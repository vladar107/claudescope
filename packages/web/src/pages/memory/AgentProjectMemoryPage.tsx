import { useMemo } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../../api/client.js';
import { useApi } from '../../api/useApi.js';
import { AgentBadge, agentLabel, ErrorBox, Spinner } from '../../components';
import { MemorySourceCard } from './MemorySourceCard.js';
import { collectNames } from './shared.js';
import './memory.css';

export function AgentProjectMemoryPage() {
  const { connectorId = '', projectId = '' } = useParams<{
    connectorId: string;
    projectId: string;
  }>();

  const { data, loading, error, reload } = useApi((signal) => api.projectMemory(projectId, signal), [projectId]);

  const label = agentLabel(connectorId);

  const agent = useMemo(
    () => data?.byAgent.find((a) => a.connectorId === connectorId) ?? null,
    [data, connectorId],
  );
  const sources = agent?.sources ?? [];
  const knownNames = useMemo(() => collectNames(sources), [sources]);

  return (
    <section className="tv-memory">
      <div className="tv-browse__crumbs">
        <Link to="/memory" className="tv-linkbtn">
          ← Memory
        </Link>
        <span className="tv-muted"> / </span>
        <Link to={`/memory/${encodeURIComponent(connectorId)}`} className="tv-linkbtn">
          {label}
        </Link>
        <span className="tv-muted"> / </span>
        <span className="tv-mono">{data?.displayName ?? projectId}</span>
      </div>

      <header className="tv-memory-connector__head">
        <AgentBadge connectorId={connectorId} />
        <h1 className="tv-page-title" style={{ marginBottom: 0 }}>
          {label} memory
        </h1>
      </header>

      {loading ? (
        <Spinner size="lg" label="Loading memory…" />
      ) : error ? (
        <ErrorBox error={error} title="Failed to load memory" onRetry={reload} />
      ) : sources.length === 0 ? (
        <p className="tv-muted">No memory found for this agent in this project yet.</p>
      ) : (
        <div className="tv-memory-group__items">
          {sources.map((s) => (
            <MemorySourceCard key={s.sourcePath} source={s} knownNames={knownNames} />
          ))}
        </div>
      )}
    </section>
  );
}
