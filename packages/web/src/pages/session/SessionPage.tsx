import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { ArrowUpRight, GitBranch, GitPullRequest, MessageSquare, RefreshCw, RotateCcw, Wrench } from 'lucide-react';
import type { SessionMeta, SessionPageResponse } from '@claudescope/shared';
import { findTurnIndex } from '@claudescope/shared';
import { api, ApiError } from '../../api/client.js';
import { useMachines } from '../../api/useMachines.js';
import { getHighlighter } from '../../components/highlighter.js';
import { AgentBadge, ErrorBox, formatCost, formatCount, KeptBadge, LocalBadge, MachineBadge, ModelChips, Spinner } from '../../components';
import {
  contextLabel,
  contextLevel,
  formatBytes,
  formatDateTime,
  formatDuration,
  shortModel,
} from '../browse/format.js';
import { hasRenderableContent } from './blocks.js';
import {
  ancestorRunIds,
  RunByIdContext,
  SubagentBlock,
  SubagentJumpMenu,
  SubagentsByToolUseContext,
  ThreadList,
  useHashTarget,
} from './ThreadView.js';
import { useProgressiveMount } from './useProgressiveMount.js';
import { holdAnchor, useScrollRestore } from './useScrollRestore.js';
import { holdBottom, isNearBottom, useLiveSession } from './useLiveSession.js';
import { ChangesetPanel } from './ChangesetPanel.js';
import { buildChangeset } from './changeset.js';
import { DeleteKept } from './DeleteKept.js';
import { ExportMenu } from './ExportMenu.js';
import { ContinueMenu } from './ContinueMenu.js';
import { SessionSearchContext } from './SearchContext.js';
import {
  buildSearchCorpus,
  findMatches,
  revealForMatch,
  sameMatch,
  type FinderMatch,
  type RoleFilter,
} from './search.js';
import { SecretsContext, SecretsMenu, useSecretsByRow } from './Secrets.js';
import { SessionFinder } from './SessionFinder.js';
import { highlightMatchInBlock, clearHighlights } from './finderDom.js';
import { resolveHash, type HashAnchor } from './hashAnchor.js';
import { mergeUpdate } from './sessionUpdate.js';
import { SubagentThreadsContext, useSubagentThreads } from './useSubagentThreads.js';
import './session.css';

function groupByToolUse<T extends { toolUseId?: string; startedAt?: string }>(runs: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const run of runs) {
    if (!run.toolUseId) continue;
    const list = map.get(run.toolUseId);
    if (list) list.push(run);
    else map.set(run.toolUseId, [run]);
  }
  for (const list of map.values()) list.sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
  return map;
}

export function SessionPage() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<SessionPageResponse | null>(null);
  const shown = useRef(data);
  shown.current = data;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const refreshController = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setData(null);
    api
      .getSessionPage(id, {}, controller.signal)
      .then((res) => {
        setData(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (err instanceof ApiError && err.status === 0) return;
        setError(err);
        setLoading(false);
      });
    return () => controller.abort();
  }, [id, reloadKey]);

  useEffect(() => () => refreshController.current?.abort(), [id]);

  const stickCancelled = useRef(false);
  useEffect(() => {
    stickCancelled.current = false;
    return () => {
      stickCancelled.current = true;
    };
  }, [id]);

  const refresh = useCallback(
    async (opts?: { silent?: boolean }): Promise<boolean> => {
      if (!id || loading || refreshing) return false;
      refreshController.current?.abort();
      const controller = new AbortController();
      refreshController.current = controller;
      if (!opts?.silent) setRefreshing(true);
      try {
        const known = shown.current;
        const update = await api.getSessionPage(id, { settled: known?.settled }, controller.signal);
        const res = known ? mergeUpdate(known, update) : update;
        const scroller = document.querySelector('main.tv-main');
        const pin = scroller instanceof HTMLElement && isNearBottom(scroller);
        setData(res);
        if (pin && scroller instanceof HTMLElement) {
          holdBottom(scroller, () => stickCancelled.current);
        }
        return true;
      } catch (err: unknown) {
        if (
          !(err instanceof DOMException && err.name === 'AbortError') &&
          !(err instanceof ApiError && err.status === 0)
        ) {
          console.error('Session refresh failed', err);
        }
        return false;
      } finally {
        if (!opts?.silent) setRefreshing(false);
      }
    },
    [id, loading, refreshing],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        void refresh();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [refresh]);

  const refreshSilently = useCallback(() => refresh({ silent: true }), [refresh]);
  useLiveSession({ sessionId: id, active: data !== null && !loading, refreshSilently });

  if (!id) return <ErrorBox error="Missing session id" />;
  if (loading) return <Spinner size="lg" label="Loading session…" />;
  if (error) return <ErrorBox error={error} onRetry={() => setReloadKey((k) => k + 1)} />;
  if (!data) return null;

  return <SessionView data={data} onRefresh={() => void refresh()} refreshing={refreshing} />;
}

function SessionView({
  data,
  onRefresh,
  refreshing,
}: {
  data: SessionPageResponse;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const { meta, thread, subagents } = data;
  const title = meta.title || 'Untitled session';
  const duration = formatDuration(meta.startedAt, meta.endedAt);
  const [searchParams] = useSearchParams();
  const machines = useMachines();

  const items = useMemo(() => thread.filter((t) => hasRenderableContent(t.blocks)), [thread]);

  const subagentsByToolUseId = useMemo(() => groupByToolUse(subagents), [subagents]);
  const secretsByRow = useSecretsByRow(data.secrets);
  const orphanSubagents = useMemo(() => subagents.filter((s) => !s.toolUseId), [subagents]);
  const runById = useMemo(() => new Map(subagents.map((s) => [s.agentId, s])), [subagents]);
  const subagentThreads = useSubagentThreads(meta.id, subagents);
  const { threads, errors, hold, retry, findTurn, searchedTurn } = subagentThreads;
  const runs = useMemo(
    () => subagents.map((s) => ({ ...s, thread: threads.get(s.agentId) ?? [] })),
    [subagents, threads],
  );
  const isLoading = (agentId: string): boolean => !threads.has(agentId) && !errors.has(agentId);

  const { visibleItems, allMounted, mounted, ensureMounted, sentinelRef } =
    useProgressiveMount(items);

  const spawnTurnBySubagentId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      for (const block of item.blocks) {
        if (block.kind !== 'tool') continue;
        for (const run of subagentsByToolUseId.get(block.id) ?? []) map.set(run.agentId, item.uuid);
      }
    }
    for (const run of subagents) {
      if (map.has(run.agentId)) continue;
      for (const id of ancestorRunIds(run, runById)) {
        const uuid = map.get(id);
        if (uuid !== undefined) {
          map.set(run.agentId, uuid);
          break;
        }
      }
    }
    return map;
  }, [items, subagents, subagentsByToolUseId, runById]);

  const hashTarget = useHashTarget();
  const hashAnchor = useMemo(() => resolveHash(hashTarget, thread, runs), [hashTarget, thread, runs]);
  const hashIsRun = hashTarget.startsWith('subagent-');
  const hashRunId = hashAnchor?.runId;
  // A link can name a turn inside a run that is not loaded.
  const hashUnknown =
    hashTarget !== '' && hashRunId === undefined && subagents.length > 0 && findTurnIndex(thread, hashTarget) < 0;
  useEffect(() => {
    if (hashUnknown) findTurn(hashTarget);
  }, [hashUnknown, hashTarget, findTurn]);
  // The runs that hold the target element, which exists only once their threads are shown.
  const hashChain = useMemo(() => {
    const run = hashRunId === undefined ? undefined : runById.get(hashRunId);
    if (!run) return [];
    return [...(hashIsRun ? [] : [run.agentId]), ...ancestorRunIds(run, runById)];
  }, [hashRunId, hashIsRun, runById]);
  useEffect(() => hold(hashChain), [hold, hashChain]);
  const hashSearching = hashUnknown && searchedTurn !== hashTarget;
  const hashPending = hashSearching || hashChain.some(isLoading);
  const mountHashAnchor = useCallback(
    ({ elementId, runId }: HashAnchor) => {
      const turn = runId === undefined ? elementId : spawnTurnBySubagentId.get(runId);
      if (turn) ensureMounted(turn);
    },
    [spawnTurnBySubagentId, ensureMounted],
  );
  useEffect(() => {
    if (!hashAnchor || allMounted || hashSearching) return;
    if (!document.getElementById(hashAnchor.elementId)) mountHashAnchor(hashAnchor);
  }, [hashAnchor, allMounted, hashSearching, mounted, mountHashAnchor]);

  const hashScrolledForId = useRef<string | null>(null);
  useEffect(() => {
    if (hashScrolledForId.current === meta.id) return;
    if (!hashAnchor) {
      hashScrolledForId.current = meta.id;
      return;
    }
    const el = document.getElementById(hashAnchor.elementId);
    if (!el) {
      if (allMounted) {
        if (!hashPending) hashScrolledForId.current = meta.id;
        return;
      }
      if (!hashSearching) mountHashAnchor(hashAnchor);
      return;
    }
    hashScrolledForId.current = meta.id;
    const scroller = el.closest('main.tv-main');
    if (hashIsRun || !(scroller instanceof HTMLElement)) {
      el.scrollIntoView({ block: 'center' });
    } else {
      // An off-screen turn keeps its placeholder height, so a turn nested in it has no usable position.
      for (
        let outer = el.parentElement?.closest<HTMLElement>('article.tv-turn');
        outer;
        outer = outer.parentElement?.closest<HTMLElement>('article.tv-turn')
      ) {
        outer.style.contentVisibility = 'visible';
      }
      const centered = () => Math.max(24, (scroller.clientHeight - el.getBoundingClientRect().height) / 2);
      holdAnchor(scroller, el, centered, () => false);
    }
    el.classList.add('is-targeted');
    window.setTimeout(() => el.classList.remove('is-targeted'), 2400);
  }, [meta.id, mounted, allMounted, hashAnchor, hashIsRun, hashSearching, hashPending, threads, mountHashAnchor]);

  const mainPaths = useMemo(() => buildChangeset(thread, []).map((c) => c.path), [thread]);
  const changedFileCount = useMemo(
    () => new Set([...mainPaths, ...subagents.flatMap((s) => s.editedFiles ?? [])]).size,
    [mainPaths, subagents],
  );
  const editingRunIds = useMemo(() => subagents.filter((s) => s.editedFiles).map((s) => s.agentId), [subagents]);
  const [tab, setTab] = useState<'conversation' | 'changes'>(() =>
    searchParams.get('tab') === 'changes' && changedFileCount > 0 ? 'changes' : 'conversation',
  );
  const [changesOpened, setChangesOpened] = useState(tab === 'changes');
  if (tab === 'changes' && !changesOpened) setChangesOpened(true);
  useEffect(() => {
    if (tab === 'changes') return hold(editingRunIds);
  }, [tab, hold, editingRunIds]);
  // Once shown, the changes stay while a run that starts to edit is loading.
  const [changesReady, setChangesReady] = useState(false);
  if (changesOpened && !changesReady && !editingRunIds.some(isLoading)) setChangesReady(true);
  const changes = useMemo(() => (changesReady ? buildChangeset(thread, runs) : null), [changesReady, thread, runs]);
  const hasFailed = (agentId: string): boolean => errors.has(agentId) && !threads.has(agentId);
  const failedEditingRunIds = editingRunIds.filter(hasFailed);

  const [query, setQuery] = useState(() => searchParams.get('find') ?? '');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all');
  const [active, setActive] = useState<{ match: FinderMatch; query: string; role: RoleFilter } | null>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useScrollRestore({ sessionId: meta.id, items, mounted, allMounted, ensureMounted, threadRef });

  useEffect(() => {
    const t = window.setTimeout(
      () => setDebouncedQuery(query.trim().length >= 2 ? query.trim() : ''),
      200,
    );
    return () => window.clearTimeout(t);
  }, [query]);

  const searching = debouncedQuery.length > 0;
  const corpus = useMemo(
    () => (searching ? buildSearchCorpus(thread, runs, groupByToolUse(runs)) : null),
    [searching, thread, runs],
  );
  useEffect(() => {
    if (searching) return hold(subagents.map((s) => s.agentId));
  }, [searching, hold, subagents]);
  const unsearchedRunIds = searching ? subagents.map((s) => s.agentId).filter(hasFailed) : [];

  const matches = useMemo(
    () => (corpus ? findMatches(corpus, debouncedQuery, roleFilter) : []),
    [corpus, debouncedQuery, roleFilter],
  );
  const count = matches.length;

  // The matches change while subagents load, and the reader stays at the same one.
  const activeIndex = useMemo(() => {
    if (!active || active.query !== debouncedQuery || active.role !== roleFilter) return 0;
    return Math.max(0, matches.findIndex((m) => sameMatch(m, active.match)));
  }, [active, matches, debouncedQuery, roleFilter]);
  const activeMatch = matches[activeIndex];
  const reveal = useMemo(() => {
    const base = revealForMatch(activeMatch);
    const subagentIds = new Set(base.subagentIds);
    const targets = [...base.subagentIds, ...(hashRunId && hashIsRun ? [hashRunId] : [])];
    for (const id of targets) {
      const run = runById.get(id);
      if (run) for (const ancestor of ancestorRunIds(run, runById)) subagentIds.add(ancestor);
    }
    const hashRun = hashRunId && !hashIsRun ? runById.get(hashRunId) : undefined;
    const hashRunIds = new Set(hashRun ? [hashRun.agentId, ...ancestorRunIds(hashRun, runById)] : []);
    return { blockIds: base.blockIds, subagentIds, hashRunIds };
  }, [activeMatch, hashIsRun, hashRunId, runById]);

  // Scrolling on every mount would pull the reader back to the active match.
  const highlighted = useRef<{ match: FinderMatch; query: string } | null>(null);
  useEffect(() => {
    const done = highlighted.current;
    if (done && activeMatch && sameMatch(done.match, activeMatch) && done.query === debouncedQuery) return;
    const container = threadRef.current;
    clearHighlights();
    highlighted.current = null;
    if (!container || !activeMatch) return;
    const anchorUuid = activeMatch.subagentId
      ? spawnTurnBySubagentId.get(activeMatch.subagentId)
      : activeMatch.turnUuid;
    if (anchorUuid) ensureMounted(anchorUuid);
    let readerScrolled = false;
    const onReaderScroll = () => {
      readerScrolled = true;
    };
    window.addEventListener('wheel', onReaderScroll, { passive: true });
    window.addEventListener('touchmove', onReaderScroll, { passive: true });
    const run = () => {
      if (highlightMatchInBlock(container, activeMatch, debouncedQuery, !readerScrolled)) {
        highlighted.current = { match: activeMatch, query: debouncedQuery };
        // The reader can step on before this effect runs.
        setActive((now) =>
          now === active ? { match: activeMatch, query: debouncedQuery, role: roleFilter } : now,
        );
      }
    };
    run();
    // Again once a block or run that was just opened shows its text.
    const t = window.setTimeout(run, 200);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('wheel', onReaderScroll);
      window.removeEventListener('touchmove', onReaderScroll);
    };
  }, [activeMatch, debouncedQuery, roleFilter, mounted, spawnTurnBySubagentId, ensureMounted]);

  useEffect(() => clearHighlights, []);

  // A block that gets its colours later replaces its text, and with it the marked match.
  useEffect(() => void getHighlighter(), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const step = (delta: number) => {
    const match = matches[(activeIndex + delta + count) % count];
    if (match) setActive({ match, query: debouncedQuery, role: roleFilter });
  };

  const threadView = useMemo(
    () => (
      <SessionSearchContext.Provider value={reveal}>
        <div className="tv-session__thread" ref={threadRef}>
          {items.length > 0 ? (
            <div className="tv-token-legend" aria-hidden="true">
              <span className="tv-token-legend__label">Tokens</span>
              <span className="tv-token-legend__item">
                <span className="tv-token-legend__dot tv-token-legend__dot--in" /> input
              </span>
              <span className="tv-token-legend__item">
                <span className="tv-token-legend__dot tv-token-legend__dot--out" /> output
              </span>
              <span className="tv-token-legend__item">
                <span className="tv-token-legend__dot tv-token-legend__dot--cache" /> cache read · write
              </span>
            </div>
          ) : null}
          {items.length === 0 ? (
            <p className="tv-muted">This session has no renderable messages.</p>
          ) : (
            <ThreadList items={visibleItems} />
          )}
          {allMounted ? null : (
            <p className="tv-muted" ref={sentinelRef}>
              Rendering {items.length - visibleItems.length} more turns…
            </p>
          )}

          {orphanSubagents.length > 0 ? (
            <section className="tv-session__orphans">
              <h2 className="tv-session__orphans-title">
                Other subagents
                <span className="tv-muted"> (not linked to a tool call)</span>
              </h2>
              {orphanSubagents.map((run) => (
                <SubagentBlock key={run.agentId} run={run} />
              ))}
            </section>
          ) : null}
        </div>
      </SessionSearchContext.Provider>
    ),
    [reveal, items, visibleItems, allMounted, orphanSubagents, sentinelRef],
  );

  return (
    <div className="tv-session">
      <header className="tv-session__header">
        <div className="tv-session__crumbs">
          <nav className="tv-session__trail" aria-label="Breadcrumb">
            <Link to="/" className="tv-linkbtn">
              ← Projects
            </Link>
            {meta.projectId ? (
              <>
                <span className="tv-muted"> / </span>
                <Link
                  to={`/projects/${meta.projectId}`}
                  className="tv-linkbtn tv-mono"
                  title={`All ${meta.projectDisplayName || 'project'} sessions`}
                >
                  {meta.projectDisplayName || 'project'}
                </Link>
              </>
            ) : null}
          </nav>
          <SubagentJumpMenu subagents={subagents} />
          <SecretsMenu secrets={data.secrets ?? []} scan={meta.secrets} />
          {data.resume ? (
            <ContinueMenu
              resume={data.resume}
              connectorId={meta.connectorId}
              projectName={meta.projectDisplayName}
              branch={meta.gitBranch}
            />
          ) : null}
          {meta.kept ? <DeleteKept meta={meta} /> : null}
          <ExportMenu meta={meta} load={() => api.getSession(meta.id)} />
          <button
            type="button"
            className="tv-session__action"
            onClick={onRefresh}
            disabled={refreshing}
            title="Reload the latest messages without losing your place (⌘R)"
          >
            {refreshing ? (
              <Spinner size="sm" label="Refreshing…" />
            ) : (
              <>
                <RefreshCw size={14} aria-hidden="true" /> Refresh
              </>
            )}
          </button>
          <SessionFinder
            query={query}
            onQuery={setQuery}
            roleFilter={roleFilter}
            onRoleFilter={setRoleFilter}
            count={count}
            activeIndex={activeIndex}
            pending={searching && subagents.some((s) => isLoading(s.agentId))}
            onPrev={() => step(-1)}
            onNext={() => step(1)}
            inputRef={inputRef}
          />
        </div>

        <div className="tv-session__titlebar">
          <h1 className="tv-session__title" title={title}>
            {title}
            {meta.titleDerived ? (
              <span
                className="tv-chip tv-session__derived"
                title="No stored title — derived from the first message"
              >
                untitled · from first message
              </span>
            ) : null}
            {meta.hasSidechain ? (
              <span className="tv-chip tv-chip--sidechain" title="Includes subagent/sidechain transcripts">
                {subagents.length} subagent{subagents.length === 1 ? '' : 's'}
              </span>
            ) : null}
          </h1>
          {meta.prUrl ? (
            <a
              href={meta.prUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="tv-session__pr-btn"
            >
              <GitPullRequest size={14} aria-hidden="true" /> PR
              <ArrowUpRight size={12} aria-hidden="true" />
            </a>
          ) : null}
        </div>

        <div className="tv-session__primary">
          <AgentBadge connectorId={meta.connectorId} />
          {machines.length > 1 && meta.machineId ? (
            <MachineBadge machineId={meta.machineId} machineName={meta.machineName} machines={machines} />
          ) : null}
          {meta.kept ? <KeptBadge /> : null}
          <ModelChips models={meta.models} />
          {meta.hasLocalProvider ? <LocalBadge /> : null}
          <span className="tv-session__sep" aria-hidden="true">
            │
          </span>
          <span className="tv-session__cost">{formatCost(meta.totalCostUsd)}</span>
          <span className="tv-session__tokens" title="Tokens billed across every turn of the session">
            {formatCount(meta.totalTokens)} total tokens
          </span>
          <ContextFigure meta={meta} />
          {duration ? <span className="tv-muted">{duration}</span> : null}
        </div>

        <div className="tv-session__meta tv-muted">
          <span className="tv-session__meta-item">
            <MessageSquare size={13} aria-hidden="true" /> {meta.messageCount} messages
          </span>
          <span className="tv-session__meta-item">
            <Wrench size={13} aria-hidden="true" /> {meta.toolCallCount} tools
          </span>
          {meta.compactionCount !== undefined ? (
            <span className="tv-session__meta-item" title="Context compactions on the main thread">
              <RotateCcw size={13} aria-hidden="true" /> {meta.compactionCount} compaction
              {meta.compactionCount === 1 ? '' : 's'}
            </span>
          ) : null}
          {meta.gitBranch ? (
            <span className="tv-session__meta-item tv-mono" title="git branch">
              <GitBranch size={13} aria-hidden="true" /> {meta.gitBranch}
            </span>
          ) : null}
          <span>
            {formatDateTime(meta.startedAt)} → {formatDateTime(meta.endedAt)}
          </span>
          <span>{formatBytes(meta.sizeBytes)}</span>
        </div>
        {unsearchedRunIds.length > 0 ? (
          <ErrorBox
            error={errors.get(unsearchedRunIds[0]!)}
            title="Some subagents failed to load and were not searched"
            onRetry={() => retry(unsearchedRunIds)}
          />
        ) : null}
      </header>

      {changedFileCount > 0 ? (
        <div className="tv-session__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'conversation'}
            className={tab === 'conversation' ? 'tv-tab is-active' : 'tv-tab'}
            onClick={() => setTab('conversation')}
          >
            Conversation
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'changes'}
            className={tab === 'changes' ? 'tv-tab is-active' : 'tv-tab'}
            onClick={() => setTab('changes')}
          >
            Files changed <span className="tv-tab__count">{changedFileCount}</span>
          </button>
        </div>
      ) : null}

      {/* Switching tabs keeps the memoized thread mounted to avoid a full render. */}
      <div style={tab === 'conversation' ? undefined : { display: 'none' }}>
        <SubagentsByToolUseContext.Provider value={subagentsByToolUseId}>
          <SubagentThreadsContext.Provider value={subagentThreads}>
            <RunByIdContext.Provider value={runById}>
              <SecretsContext.Provider value={secretsByRow}>{threadView}</SecretsContext.Provider>
            </RunByIdContext.Provider>
          </SubagentThreadsContext.Provider>
        </SubagentsByToolUseContext.Provider>
      </div>

      {changedFileCount > 0 ? (
        <div
          className="tv-session__changes"
          style={tab === 'changes' ? undefined : { display: 'none' }}
        >
          {failedEditingRunIds.length > 0 ? (
            <ErrorBox
              error={errors.get(failedEditingRunIds[0]!)}
              title="The changes of some subagents failed to load"
              onRetry={() => retry(failedEditingRunIds)}
            />
          ) : null}
          {changes ? (
            <ChangesetPanel changes={changes} active={tab === 'changes'} />
          ) : (
            <Spinner label="Loading the subagents’ changes…" />
          )}
        </div>
      ) : null}
    </div>
  );
}

function ContextFigure({ meta }: { meta: SessionMeta }) {
  if (meta.contextTokens === undefined) return null;
  const level = contextLevel(meta.contextTokens, meta.contextWindow);
  return (
    <>
      <span className="tv-session__sep" aria-hidden="true">
        │
      </span>
      <span className={level ? `tv-ctx tv-ctx--${level}` : 'tv-ctx'} title={contextTitle(meta)}>
        context {contextLabel(meta.contextTokens, meta.contextWindow)}
      </span>
    </>
  );
}

function contextTitle(meta: SessionMeta): string {
  const what =
    'Context at the last turn: input + cache read + cache write of the last assistant response.';
  if (meta.contextWindow === undefined) return `${what} The window size is unknown for this model.`;
  const only = meta.models.length === 1 ? meta.models[0] : undefined;
  const model = only ? ` (${shortModel(only)})` : '';
  return `${what} Window: ${formatCount(meta.contextWindow)}${model}`;
}
