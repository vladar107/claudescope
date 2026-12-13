import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { ChevronDown, MessageSquare } from 'lucide-react';
import type {
  MachineInfo,
  MemorySearchHit,
  ProjectMeta,
  SearchResult,
  SearchScope,
  SearchType,
} from '@claudescope/shared';
import { api, ApiError } from '../../api/client.js';
import { useMachines } from '../../api/useMachines.js';
import { AgentBadge, ErrorBox, MachineBadge, machineLabel, SearchField, Spinner } from '../../components';
import './search.css';

interface SessionGroup {
  sessionId: string;
  projectId: string;
  title: string;
  machineId?: string;
  machineName?: string;
  matches: SearchResult[];
}

function shortRole(role: string): string {
  if (role === 'assistant') return 'Asst';
  if (role === 'user') return 'User';
  return role;
}

function RelevanceBar({ ratio }: { ratio: number }) {
  const pct = Math.max(8, Math.min(100, Math.round(ratio * 100)));
  const tier = ratio >= 0.5 ? 'high' : 'low';
  return (
    <span
      className={`tv-relbar tv-relbar--${tier}`}
      title={`relevance ${Math.round(ratio * 100)}%`}
      aria-hidden="true"
    >
      <span className="tv-relbar__fill" style={{ width: `${pct}%` }} />
    </span>
  );
}

const GROUP_COLLAPSE = 2;

function SearchGroup({
  group,
  projectName,
  maxScore,
  showRelevance,
  showMachine,
  machines,
}: {
  group: SessionGroup;
  projectName?: string;
  maxScore: number;
  showRelevance: boolean;
  showMachine: boolean;
  machines: MachineInfo[];
}) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? group.matches : group.matches.slice(0, GROUP_COLLAPSE);
  const hidden = group.matches.length - shown.length;
  return (
    <div className="tv-card tv-search__group">
      <div className="tv-search__group-head">
        <MessageSquare size={15} aria-hidden="true" className="tv-search__group-icon" />
        <Link
          to={`/sessions/${encodeURIComponent(group.sessionId)}`}
          className={
            group.title
              ? 'tv-search__group-title'
              : 'tv-search__group-title tv-search__result-title--untitled'
          }
        >
          {group.title || 'Untitled session'}
        </Link>
        {projectName ? <span className="tv-chip">{projectName}</span> : null}
        {showMachine && group.machineId ? (
          <MachineBadge machineId={group.machineId} machineName={group.machineName} machines={machines} />
        ) : null}
        <span className="tv-search__group-count">
          {group.matches.length} match{group.matches.length === 1 ? '' : 'es'}
        </span>
      </div>
      <div className="tv-search__matches">
        {shown.map((m) => (
          <Link
            key={m.messageUuid}
            to={`/sessions/${encodeURIComponent(group.sessionId)}#${encodeURIComponent(m.messageUuid)}`}
            className="tv-search__match"
          >
            {m.role ? <span className={roleClass(m.role)}>{shortRole(m.role)}</span> : null}
            <span
              className="tv-search__snippet"
              dangerouslySetInnerHTML={{ __html: m.snippet }}
            />
            {showRelevance ? <RelevanceBar ratio={m.score / maxScore} /> : null}
          </Link>
        ))}
        {hidden > 0 ? (
          <button type="button" className="tv-search__more" onClick={() => setExpanded(true)}>
            <ChevronDown size={14} aria-hidden="true" /> Show {hidden} more match
            {hidden === 1 ? '' : 'es'}
          </button>
        ) : null}
      </div>
    </div>
  );
}

const SEARCH_DEBOUNCE_MS = 300;

const TYPE_OPTIONS: ReadonlyArray<{ value: SearchType; label: string }> = [
  { value: 'all', label: 'All roles' },
  { value: 'user', label: 'User' },
  { value: 'assistant', label: 'Assistant' },
];

const SCOPE_OPTIONS: ReadonlyArray<{ value: SearchScope; label: string }> = [
  { value: 'sessions', label: 'Without memory' },
  { value: 'all', label: 'Including memory' },
  { value: 'memory', label: 'Memory only' },
];

function asSearchType(value: string | null): SearchType {
  return value === 'user' || value === 'assistant' ? value : 'all';
}

function asSearchScope(value: string | null): SearchScope {
  return value === 'all' || value === 'memory' ? value : 'sessions';
}

function roleClass(role: string): string {
  if (role === 'user') return 'tv-search__role tv-search__role--user';
  if (role === 'assistant') return 'tv-search__role tv-search__role--assistant';
  return 'tv-search__role';
}

function memoryLink(hit: MemorySearchHit): string {
  if (hit.scope === 'project' && hit.projectId) {
    return `/memory/${encodeURIComponent(hit.connectorId)}/${encodeURIComponent(hit.projectId)}`;
  }
  return `/memory/${encodeURIComponent(hit.connectorId)}`;
}

export function SearchPage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const query = searchParams.get('q') ?? '';
  const project = searchParams.get('project') ?? '';
  const type = asSearchType(searchParams.get('type'));
  const scope = asSearchScope(searchParams.get('scope'));
  const machine = searchParams.get('machine') ?? '';
  const exact = searchParams.get('exact') === '1' && scope !== 'memory';

  const [sessions, setSessions] = useState<SearchResult[]>([]);
  const [memory, setMemory] = useState<MemorySearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [searched, setSearched] = useState(false);

  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const machines = useMachines();
  const showMachines = machines.length > 1;
  const unlistedMachine = machine !== '' && !machines.some((m) => m.id === machine);

  const showRoleFilter = scope !== 'memory';

  function patchParams(patch: Record<string, string>) {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setSearchParams(next, { replace: true });
  }

  useEffect(() => {
    const controller = new AbortController();
    api
      .listProjects(controller.signal)
      .then(setProjects)
      .catch((err: unknown) => {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          console.warn('Failed to load projects for search filter', err);
        }
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (machine && machines.length > 0 && !machines.some((m) => m.id === machine)) {
      patchParams({ machine: '' });
    }
  }, [machine, machines]);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const trimmed = query.trim();

    if (debounceRef.current) clearTimeout(debounceRef.current);

    if (trimmed === '') {
      setSessions([]);
      setMemory([]);
      setLoading(false);
      setError(null);
      setSearched(false);
      return;
    }

    const controller = new AbortController();
    setError(null);

    debounceRef.current = setTimeout(() => {
      setLoading(true);
      api
        .search(
          {
            q: trimmed,
            project: project || undefined,
            type,
            scope,
            literal: exact,
            machine: machine || undefined,
          },
          controller.signal,
        )
        .then((res) => {
          setSessions(res.sessions);
          setMemory(res.memory);
          setSearched(true);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          if (err instanceof ApiError && err.status === 0) return;
          setError(err);
          setLoading(false);
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      controller.abort();
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query, project, type, scope, exact, machine]);

  const hasQuery = query.trim() !== '';

  const projectOptions = useMemo(
    () => [...projects].sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [projects],
  );

  const projectNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of projects) m.set(p.id, p.displayName);
    return m;
  }, [projects]);

  const sessionGroups = useMemo(() => {
    const map = new Map<string, SessionGroup>();
    for (const r of sessions) {
      const g = map.get(r.sessionId);
      if (g) g.matches.push(r);
      else {
        map.set(r.sessionId, {
          sessionId: r.sessionId,
          projectId: r.projectId,
          title: r.title,
          machineId: r.machineId,
          machineName: r.machineName,
          matches: [r],
        });
      }
    }
    return [...map.values()];
  }, [sessions]);

  const maxScore = useMemo(() => sessions.reduce((m, r) => Math.max(m, r.score), 0) || 1, [sessions]);

  const showSessions = scope !== 'memory';
  const showMemory = scope !== 'sessions';
  const totalCount =
    (showSessions ? sessions.length : 0) + (showMemory ? memory.length : 0);

  return (
    <div className="tv-search">
      <h1 className="tv-page-title">Search</h1>

      <div className="tv-search__controls">
        <SearchField
          className="tv-field--grow"
          value={query}
          onChange={(v) => patchParams({ q: v })}
          placeholder="Search transcripts…"
          ariaLabel="Search transcripts"
          autoFocus
        />
        <select
          className="tv-search__select"
          value={project}
          aria-label="Project"
          onChange={(e) => patchParams({ project: e.target.value })}
        >
          <option value="">All projects</option>
          {projectOptions.map((p) => (
            <option key={p.id} value={p.id}>
              {p.displayName}
            </option>
          ))}
        </select>
        {showMachines || unlistedMachine ? (
          <select
            className="tv-search__select"
            value={machine}
            aria-label="Machine"
            onChange={(e) => patchParams({ machine: e.target.value })}
          >
            <option value="">All machines</option>
            {unlistedMachine ? <option value={machine}>{machineLabel(machine)}</option> : null}
            {machines.map((m) => (
              <option key={m.id} value={m.id}>
                {machineLabel(m.id, m.name)}
              </option>
            ))}
          </select>
        ) : null}
        <select
          className="tv-search__select"
          value={scope}
          aria-label="Scope"
          onChange={(e) => patchParams({ scope: e.target.value })}
        >
          {SCOPE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        {showRoleFilter ? (
          <select
            className="tv-search__select"
            value={type}
            aria-label="Role"
            onChange={(e) => patchParams({ type: e.target.value })}
          >
            {TYPE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        ) : null}
        {showRoleFilter ? (
          <label className="tv-search__toggle">
            <input
              type="checkbox"
              className="tv-switch__input"
              checked={exact}
              onChange={(e) => patchParams({ exact: e.target.checked ? '1' : '' })}
            />
            <span className="tv-switch" aria-hidden="true" />
            Exact
          </label>
        ) : null}
      </div>
      {exact ? (
        <p className="tv-search__hint">
          Exact: the query is matched as one case-insensitive substring over transcript
          text, failed tool results, tool and skill names, newest first. Memory results
          stay ranked.
        </p>
      ) : null}

      {error ? (
        <ErrorBox error={error} title="Search failed" onRetry={() => patchParams({ q: query })} />
      ) : !hasQuery ? (
        <p className="tv-search__empty">Type a query above to search across all transcripts.</p>
      ) : loading && totalCount === 0 ? (
        <Spinner label="Searching…" />
      ) : searched && totalCount === 0 ? (
        <p className="tv-search__empty">
          No {exact ? 'exact ' : ''}matches for <strong>{query}</strong>
          {project ? ' in this project' : ''}.
        </p>
      ) : (
        <>
          {loading ? <Spinner label="Searching…" /> : null}
          <div className="tv-search__meta">
            {showSessions && sessions.length > 0 ? (
              <>
                {sessions.length} match{sessions.length === 1 ? '' : 'es'} across{' '}
                {sessionGroups.length} session{sessionGroups.length === 1 ? '' : 's'}
                {showMemory && memory.length > 0
                  ? ` · ${memory.length} in memory`
                  : ''}
              </>
            ) : (
              <>
                {totalCount} result{totalCount === 1 ? '' : 's'}
              </>
            )}
          </div>

          {showSessions && sessionGroups.length > 0 ? (
            <section className="tv-search__section">
              <div className="tv-search__results">
                {sessionGroups.map((g) => (
                  <SearchGroup
                    key={g.sessionId}
                    group={g}
                    projectName={projectNameById.get(g.projectId)}
                    maxScore={maxScore}
                    showRelevance={!exact}
                    showMachine={showMachines}
                    machines={machines}
                  />
                ))}
              </div>
            </section>
          ) : null}

          {showMemory && memory.length > 0 ? (
            <section className="tv-search__section">
              <h2 className="tv-search__section-title">Memory ({memory.length})</h2>
              <div className="tv-search__results">
                {memory.map((hit, i) => (
                  <Link
                    key={`${hit.connectorId}:${hit.sourcePath}:${i}`}
                    to={memoryLink(hit)}
                    className="tv-card tv-search__result"
                  >
                    <div className="tv-search__result-head">
                      <AgentBadge connectorId={hit.connectorId} />
                      <span className="tv-chip tv-search__mem-scope">
                        {hit.scope === 'project' ? 'Project' : 'Global'}
                        {hit.category ? ` · ${hit.category}` : ''}
                      </span>
                      <span className="tv-search__result-title">{hit.title}</span>
                      {hit.projectDisplayName ? (
                        <span className="tv-search__mem-project">{hit.projectDisplayName}</span>
                      ) : null}
                    </div>
                    <div
                      className="tv-search__snippet"
                      dangerouslySetInnerHTML={{ __html: hit.snippet }}
                    />
                  </Link>
                ))}
              </div>
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
