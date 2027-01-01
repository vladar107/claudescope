import {
  createContext,
  Fragment,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { Puzzle, RotateCcw } from 'lucide-react';
import {
  isSentMessage,
  parseAgentReport,
  type AgentReport,
  type CompactionInfo,
  type SubagentSummary,
  type ThreadBlock,
  type ThreadItem,
} from '@claudescope/shared';
import {
  ClampedText,
  Collapsible,
  ErrorBoundary,
  ErrorBox,
  formatCount,
  Spinner,
  TokenChips,
} from '../../components';
import { formatDateTime, shortModel } from '../browse/format.js';
import { holdAnchor } from './useScrollRestore.js';
import { ThreadBlockView, hasRenderableContent } from './blocks.js';
import {
  classifySystemText,
  isInheritedCodexContext,
  parseCommandTurn,
  type CommandTurn,
} from './text.js';
import { SessionSearchContext } from './SearchContext.js';
import { blockRevealId } from './search.js';
import { SecretMark } from './Secrets.js';
import { useJumpMenu } from './useJumpMenu.js';
import { SubagentThreadsContext } from './useSubagentThreads.js';

function subagentAnchor(agentId: string): string {
  return `subagent-${agentId}`;
}

const MAX_PARENT_HOPS = 32;

const NestDepthContext = createContext(0);

// Not a prop of each turn, or a change in one run renders every turn again.
export const SubagentsByToolUseContext = createContext<ReadonlyMap<string, SubagentSummary[]>>(new Map());

export const RunByIdContext = createContext<ReadonlyMap<string, SubagentSummary>>(new Map());

export function ancestorRunIds(run: SubagentSummary, runById: Map<string, SubagentSummary>): string[] {
  const out: string[] = [];
  let cur = run;
  for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
    const parent = cur.parentAgentId ? runById.get(cur.parentAgentId) : undefined;
    if (!parent || parent.agentId === run.agentId || out.includes(parent.agentId)) break;
    out.push(parent.agentId);
    cur = parent;
  }
  return out;
}

function nestedRunOrder(runs: SubagentSummary[]): { run: SubagentSummary; depth: number }[] {
  const known = new Set(runs.map((r) => r.agentId));
  const childrenOf = new Map<string, SubagentSummary[]>();
  const roots: SubagentSummary[] = [];
  for (const run of runs) {
    const parent = run.parentAgentId;
    if (parent && parent !== run.agentId && known.has(parent)) {
      const list = childrenOf.get(parent);
      if (list) list.push(run);
      else childrenOf.set(parent, [run]);
    } else {
      roots.push(run);
    }
  }
  const out: { run: SubagentSummary; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (run: SubagentSummary, depth: number) => {
    if (seen.has(run.agentId) || depth > MAX_PARENT_HOPS) return;
    seen.add(run.agentId);
    out.push({ run, depth });
    for (const child of childrenOf.get(run.agentId) ?? []) walk(child, depth + 1);
  };
  for (const run of roots) walk(run, 0);
  for (const run of runs) {
    if (seen.has(run.agentId)) continue;
    seen.add(run.agentId);
    out.push({ run, depth: 0 });
  }
  return out;
}

export function useHashTarget(): string {
  const read = () =>
    typeof window !== 'undefined' ? decodeURIComponent(window.location.hash.slice(1)) : '';
  const [hash, setHash] = useState(read);
  useEffect(() => {
    const onChange = () => setHash(read());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return hash;
}

export function ThreadList({ items }: { items: ThreadItem[] }) {
  return (
    <>
      {items.flatMap((item) => [
        item.compaction ? (
          <CompactionDivider key={`${item.uuid}-compaction`} compaction={item.compaction} />
        ) : null,
        <Turn key={item.uuid} item={item} />,
      ])}
    </>
  );
}

const Turn = memo(function Turn({ item }: { item: ThreadItem }) {
  if (item.compaction?.isSummaryTurn && item.blocks.every((b) => b.kind === 'text')) {
    return (
      <SystemTurn item={item} label="Compaction summary" subtitle="replaced the compacted context" />
    );
  }

  const report = item.role === 'user' ? agentReport(item) : null;
  if (report) return <AgentReportTurn item={item} report={report} />;

  const systemLabel = item.role === 'user' ? classifySystemTurn(item) : null;
  if (systemLabel) return <SystemTurn item={item} label={systemLabel} />;

  const roleClass = item.role === 'user' ? 'tv-turn--user' : 'tv-turn--assistant';
  const sidechainClass = item.isSidechain ? ' tv-turn--sidechain' : '';

  return (
    <article id={item.uuid} className={`tv-turn ${roleClass}${sidechainClass}`}>
      <div className="tv-turn__gutter" aria-hidden="true">
        <span className="tv-turn__role-dot" />
      </div>
      <div className="tv-turn__body">
        <header className="tv-turn__head">
          <span className="tv-turn__role">{item.role}</span>
          {item.isSidechain ? <span className="tv-turn__tag">subagent</span> : null}
          <SecretMark item={item} />
          {item.model ? <span className="tv-turn__model tv-mono">{shortModel(item.model)}</span> : null}
          <span className="tv-turn__spacer" />
          {item.usage ? <TokenChips usage={item.usage} /> : null}
          {item.timestamp ? (
            <a
              className="tv-turn__time tv-muted"
              href={`#${item.uuid}`}
              title={`${formatDateTime(item.timestamp)} · click to anchor`}
            >
              {formatDateTime(item.timestamp)}
            </a>
          ) : null}
        </header>
        <div className="tv-turn__content">
          {item.blocks.map((block, i) => (
            <Fragment key={i}>
              <RevealableBlock
                blockId={blockRevealId(item.uuid, i)}
                block={block}
                role={item.role}
              />
              {block.kind === 'tool' ? <SpawnedSubagents toolUseId={block.id} /> : null}
            </Fragment>
          ))}
        </div>
      </div>
    </article>
  );
});

function SpawnedSubagents({ toolUseId }: { toolUseId: string }) {
  const runs = useContext(SubagentsByToolUseContext).get(toolUseId);
  const depth = useContext(NestDepthContext);
  if (!runs || depth > MAX_PARENT_HOPS) return null;
  return runs.map((run) => <SubagentBlock key={run.agentId} run={run} />);
}

function RevealableBlock({
  blockId,
  block,
  role,
}: {
  blockId: string;
  block: ThreadBlock;
  role: ThreadItem['role'];
}) {
  const { blockIds } = useContext(SessionSearchContext);
  return (
    <div className="tv-block" data-block-id={blockId}>
      <ErrorBoundary
        resetKeys={[block]}
        fallback={(error) => <ErrorBox error={error} title="This block failed to render" />}
      >
        <ThreadBlockView block={block} role={role} forceOpen={blockIds.has(blockId)} />
      </ErrorBoundary>
    </div>
  );
}

function turnText(item: ThreadItem): string {
  return item.blocks.map((b) => (b.kind === 'text' ? b.text : '')).join('');
}

function classifySystemTurn(item: ThreadItem): string | null {
  if (item.blocks.some((b) => b.kind === 'tool' || b.kind === 'attachment')) return null;
  const text = turnText(item);
  if (
    item.blocks.every((block) => block.kind === 'text') &&
    isInheritedCodexContext(text, item.isSidechain)
  ) {
    return 'Inherited parent context';
  }
  if (isSentMessage(text, item.isMeta === true)) return 'Message from another session';
  return classifySystemText(text);
}

function agentReport(item: ThreadItem): AgentReport | null {
  if (!item.isMeta || !item.blocks.every((b) => b.kind === 'text')) return null;
  return parseAgentReport(turnText(item), true);
}

function AgentReportTurn({ item, report }: { item: ThreadItem; report: AgentReport }) {
  const run = useContext(RunByIdContext).get(report.from);
  return (
    <SystemTurn
      item={item}
      label="Message from a subagent"
      subtitle={run?.description || run?.slug || report.from}
      body={<ClampedText className="tv-system-turn__pre" text={report.text} />}
    />
  );
}

function SystemTurn({
  item,
  label,
  subtitle,
  body,
}: {
  item: ThreadItem;
  label: string;
  subtitle?: ReactNode;
  body?: ReactNode;
}) {
  const { blockIds } = useContext(SessionSearchContext);
  const forceOpen = item.blocks.some((_, i) => blockIds.has(blockRevealId(item.uuid, i)));
  const cmd = parseCommandTurn(turnText(item));
  const readable = body ?? (cmd ? <CommandBody cmd={cmd} /> : null);
  return (
    <article id={item.uuid} className="tv-turn tv-turn--system">
      <div className="tv-turn__gutter" aria-hidden="true">
        <span className="tv-turn__role-dot" />
      </div>
      <div className="tv-turn__body">
        <Collapsible
          className="tv-collapsible--system"
          icon="⚙︎"
          title={label}
          subtitle={cmd ? commandSubtitle(cmd) : (subtitle ?? 'system / harness message')}
          headerExtra={
            <>
              <SecretMark item={item} />
              {item.timestamp ? (
                <a className="tv-turn__time tv-muted" href={`#${item.uuid}`}>
                  {formatDateTime(item.timestamp)}
                </a>
              ) : null}
            </>
          }
          open={forceOpen || undefined}
        >
          {/* The search counts the raw text, and a command or a report shows only parts of it. */}
          {readable && !forceOpen ? (
            readable
          ) : (
            item.blocks.map((block, i) =>
              block.kind === 'text' ? (
                <div key={i} data-block-id={blockRevealId(item.uuid, i)}>
                  <ClampedText className="tv-system-turn__pre" text={block.text} forceExpand={forceOpen} />
                </div>
              ) : null,
            )
          )}
        </Collapsible>
      </div>
    </article>
  );
}

function CompactionDivider({ compaction }: { compaction: CompactionInfo }) {
  const [open, setOpen] = useState(false);
  const span = compactionSpan(compaction);
  const summary = compaction.summary?.trim();
  return (
    <div className="tv-compaction">
      <div className="tv-compaction__line">
        <span className="tv-compaction__label">
          <RotateCcw size={12} aria-hidden="true" /> Context compacted
          {compaction.trigger ? <> · {compaction.trigger}</> : null}
          {span ? <> · <span className="tv-compaction__span">{span}</span></> : null}
          {summary ? (
            <button
              type="button"
              className="tv-compaction__toggle"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
            >
              summary <span aria-hidden="true">{open ? '▾' : '▸'}</span>
            </button>
          ) : null}
        </span>
      </div>
      {open && summary ? (
        <ClampedText className="tv-system-turn__pre tv-compaction__summary" text={summary} />
      ) : null}
    </div>
  );
}

function compactionSpan({ preTokens, postTokens }: CompactionInfo): string {
  if (preTokens !== undefined && postTokens !== undefined) {
    return `${formatCount(preTokens)} → ${formatCount(postTokens)}`;
  }
  if (preTokens !== undefined) return `before ${formatCount(preTokens)}`;
  if (postTokens !== undefined) return `after ${formatCount(postTokens)}`;
  return '';
}

function commandSubtitle(cmd: CommandTurn) {
  if (cmd.kind === 'slash')
    return <span className="tv-mono">{cmd.name + (cmd.args ? ` ${cmd.args}` : '')}</span>;
  if (cmd.kind === 'bash-input') return <span className="tv-mono">{cmd.command}</span>;
  return 'system / harness message';
}

function CommandBody({ cmd }: { cmd: CommandTurn }) {
  switch (cmd.kind) {
    case 'slash':
      return (
        <div className="tv-cmd">
          <code className="tv-cmd__slash">
            {cmd.name}
            {cmd.args ? <span className="tv-cmd__args"> {cmd.args}</span> : null}
          </code>
        </div>
      );
    case 'bash-input':
      return (
        <div className="tv-cmd">
          <code className="tv-cmd__line">
            <span className="tv-cmd__prompt" aria-hidden="true">$ </span>
            {cmd.command}
          </code>
        </div>
      );
    case 'bash-output':
      return <CommandOutput stdout={cmd.stdout} stderr={cmd.stderr} />;
    case 'local-output':
      return <ClampedText className="tv-system-turn__pre" text={cmd.text} />;
  }
}

function CommandOutput({ stdout, stderr }: { stdout: string; stderr: string }) {
  const out = stdout.replace(/\s+$/, '');
  const err = stderr.replace(/\s+$/, '');
  if (!out && !err) return <p className="tv-system-turn__empty tv-muted">(no output)</p>;
  return (
    <>
      {out ? <ClampedText className="tv-system-turn__pre" text={out} /> : null}
      {err ? (
        <div className="tv-cmd__stderr">
          {out ? <span className="tv-cmd__stderr-label">stderr</span> : null}
          <ClampedText className="tv-system-turn__pre" text={err} />
        </div>
      ) : null}
    </>
  );
}

export function SubagentBlock({ run }: { run: SubagentSummary }) {
  const anchor = subagentAnchor(run.agentId);
  const hashTarget = useHashTarget();
  const { subagentIds, hashRunIds } = useContext(SessionSearchContext);
  const depth = useContext(NestDepthContext);
  const forceOpen = subagentIds.has(run.agentId);
  const holdsHashTurn = hashRunIds.has(run.agentId);
  const [open, setOpen] = useState(holdsHashTurn);
  const [heldHashTurn, setHeldHashTurn] = useState(holdsHashTurn);
  // Not in an effect: the page looks for the turn right after the render that names its run.
  if (holdsHashTurn !== heldHashTurn) {
    setHeldHashTurn(holdsHashTurn);
    if (holdsHashTurn) setOpen(true);
  }
  const isOpen = open || forceOpen;
  const ref = useRef<HTMLDivElement>(null);

  const { threads, errors, hold, retry } = useContext(SubagentThreadsContext);
  const thread = threads.get(run.agentId);
  const error = errors.get(run.agentId);
  useEffect(() => {
    if (isOpen) return hold([run.agentId]);
  }, [isOpen, hold, run.agentId]);

  useEffect(() => {
    if (hashTarget !== anchor) return;
    setOpen(true);
    const el = ref.current;
    if (!el) return;
    const scroller = el.closest('main.tv-main');
    if (!(scroller instanceof HTMLElement)) {
      el.scrollIntoView({ block: 'start' });
      return;
    }
    // Lazy turn sizing moves the target during smooth scrolling.
    let cancelled = false;
    holdAnchor(scroller, el, () => 0, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [hashTarget, anchor]);

  const items = useMemo(() => thread?.filter((t) => hasRenderableContent(t.blocks)), [thread]);

  return (
    <div id={anchor} ref={ref} className="tv-subagent">
      <Collapsible
        className="tv-collapsible--subagent"
        open={isOpen}
        onToggle={setOpen}
        icon="🧩"
        title={
          <>
            Subagent · <span className="tv-mono">{run.agentType || 'agent'}</span>
          </>
        }
        subtitle={run.description || run.slug || run.agentId}
        headerExtra={
          <span className="tv-subagent__stats">
            <span className="tv-muted">
              {run.messageCount} turns · {run.toolCallCount} tools
            </span>
            <TokenChips totalOnly total={run.totalTokens} />
          </span>
        }
      >
        <div className="tv-subagent__thread">
          {error === undefined ? null : (
            <ErrorBox error={error} title="This subagent failed to load" onRetry={() => retry([run.agentId])} />
          )}
          {items === undefined ? (
            error === undefined ? <Spinner size="sm" label="Loading subagent…" /> : null
          ) : items.length === 0 ? (
            <p className="tv-muted">No renderable messages in this subagent run.</p>
          ) : (
            <NestDepthContext.Provider value={depth + 1}>
              <ThreadList items={items} />
            </NestDepthContext.Provider>
          )}
        </div>
      </Collapsible>
    </div>
  );
}

export function SubagentJumpMenu({ subagents }: { subagents: SubagentSummary[] }) {
  const { open, setOpen, ref } = useJumpMenu();
  const ordered = useMemo(() => nestedRunOrder(subagents), [subagents]);

  if (subagents.length === 0) return null;
  return (
    <details ref={ref} className="tv-subagent-menu" open={open}>
      <summary
        onClick={(e) => {
          e.preventDefault();
          setOpen((o) => !o);
        }}
      >
        <Puzzle size={14} aria-hidden="true" /> Subagents{' '}
        <span className="tv-subagent-menu__count">{subagents.length}</span>
      </summary>
      <ul className="tv-subagent-menu__list">
        {ordered.map(({ run: s, depth }) => (
          <li key={s.agentId} style={{ '--tv-menu-depth': depth } as CSSProperties}>
            <a
              href={`#${subagentAnchor(s.agentId)}`}
              className="tv-subagent-menu__item"
              onClick={() => setOpen(false)}
            >
              {depth > 0 ? (
                <span className="tv-subagent-menu__nest" aria-hidden="true">
                  ↳
                </span>
              ) : null}
              <span className="tv-subagent-menu__type">{s.agentType || 'agent'}</span>
              <span className="tv-subagent-menu__desc">
                {s.description || s.slug || s.agentId}
              </span>
              {s.toolUseId ? null : <span className="tv-subagent-menu__orphan">unlinked</span>}
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}
