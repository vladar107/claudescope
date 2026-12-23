import { useParams } from 'react-router';
import { api } from '../../api/client.js';
import { useApi } from '../../api/useApi.js';
import { ErrorBox, Spinner } from '../../components';
import { ConnectorMemoryCard } from './shared.js';
import './memory.css';

export function ProjectMemoryPage() {
  const { projectId = '' } = useParams<{ projectId: string }>();

  const { data, loading, error, reload } = useApi((signal) => api.projectMemory(projectId, signal), [projectId]);

  const byAgent = (data?.byAgent ?? []).filter((a) => a.sources.length > 0);

  if (loading) return <Spinner size="lg" label="Loading memory…" />;
  if (error) {
    return <ErrorBox error={error} title="Failed to load memory" onRetry={reload} />;
  }
  if (byAgent.length === 0) {
    return <p className="tv-muted">No memory found for this project yet.</p>;
  }

  return (
    <div className="tv-memory__connectors">
      {byAgent.map((a) => (
        <ConnectorMemoryCard
          key={a.connectorId}
          connectorId={a.connectorId}
          label={a.label}
          sources={a.sources}
        />
      ))}
    </div>
  );
}
