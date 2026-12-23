import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import type {
  AgentExtensions,
  AgentSkills,
  AgentSubagents,
  ExtensionsResponse,
  InstalledPlugin,
  SkillsConnectorOverview,
  SkillsResponse,
  SubagentsConnectorOverview,
  SubagentsResponse,
} from '@claudescope/shared';
import { api } from '../../api/client.js';
import { AgentBadge, ErrorBox, Spinner } from '../../components';
import { isBenignError } from '../memory/shared.js';
import './extensions.css';

interface CardData {
  connectorId: string;
  label: string;
  skills?: SkillsConnectorOverview;
  skillsAgent?: AgentSkills;
  subagents?: SubagentsConnectorOverview;
  subagentsAgent?: AgentSubagents;
  ext?: AgentExtensions;
}

function buildCards(
  skills: SkillsResponse,
  subagents: SubagentsResponse,
  extensions: ExtensionsResponse,
): CardData[] {
  const cards: CardData[] = skills.connectors.map((c) => ({
    connectorId: c.connectorId,
    label: c.label,
    skills: c,
    skillsAgent: skills.agents.find((a) => a.connectorId === c.connectorId),
  }));
  const cardFor = (connectorId: string, label: string): CardData => {
    let card = cards.find((c) => c.connectorId === connectorId);
    if (!card) {
      card = { connectorId, label };
      cards.push(card);
    }
    return card;
  };
  for (const s of subagents.connectors) {
    const card = cardFor(s.connectorId, s.label);
    card.subagents = s;
    card.subagentsAgent = subagents.agents.find((a) => a.connectorId === s.connectorId);
  }
  for (const e of extensions.agents) cardFor(e.connectorId, e.label).ext = e;
  return cards;
}

export function ExtensionsPage() {
  const [cards, setCards] = useState<CardData[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    Promise.all([
      api.skills(controller.signal),
      api.subagents(controller.signal),
      api.extensions(controller.signal),
    ])
      .then(([skills, subagents, extensions]) => {
        setCards(buildCards(skills, subagents, extensions));
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (isBenignError(err)) return;
        setError(err);
        setLoading(false);
      });
    return () => controller.abort();
  }, [reloadKey]);

  return (
    <div className="tv-skills">
      <h1 className="tv-page-title">Extensions</h1>
      <p className="tv-skills__lede tv-muted">
        Everything each agent can load from its home directory and from the projects indexed here — skills,
        subagents, MCP servers, hooks, and plugins — read live. Skills and subagents also show how often
        they were used.
      </p>

      {loading ? (
        <Spinner size="lg" label="Loading extensions…" />
      ) : error ? (
        <ErrorBox
          error={error}
          title="Failed to load extensions"
          onRetry={() => setReloadKey((k) => k + 1)}
        />
      ) : !cards || cards.length === 0 ? (
        <p className="tv-muted">No extensions found yet.</p>
      ) : (
        <div className="tv-project-grid">
          {cards.map((c) => (
            <AgentExtensionsCard key={c.connectorId} card={c} />
          ))}
        </div>
      )}
    </div>
  );
}

// A project row is a repository's switch for a plugin, so one plugin can have several rows.
function countPlugins(plugins: InstalledPlugin[]): number {
  return new Set(
    plugins.filter((p) => p.installed !== false).map((p) => `${p.name}@${p.marketplace ?? ''}`),
  ).size;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function AgentExtensionsCard({ card }: { card: CardData }) {
  const { connectorId, label, skills: c, skillsAgent, subagents: sub, subagentsAgent, ext } = card;
  const skillsSupported = c?.supported ?? false;
  const subagentsSupported = sub?.supported ?? false;
  const mcp = ext?.mcpServers ?? null;
  const hooks = ext?.hooks ?? null;
  const plugins = ext?.plugins ?? null;
  const anySupported =
    skillsSupported || subagentsSupported || mcp !== null || hooks !== null || plugins !== null;

  const body = (
    <>
      <div className="tv-skills-card__head">
        <AgentBadge connectorId={connectorId} />
        <span className="tv-project-card__name">{label}</span>
        {skillsSupported && c && !c.usageSignal ? (
          <span
            className="tv-chip tv-skills-card__flag"
            title={skillsAgent?.usageNote ?? "This agent's format records no skill invocation"}
          >
            usage unavailable
          </span>
        ) : null}
      </div>

      {anySupported ? (
        <>
          {skillsSupported && c ? (
            <div className="tv-skills-card__counts tv-muted">
              {plural(c.installed, 'skill')}
              {c.usageSignal && c.installed > 0 ? (
                <>
                  {' '}
                  · {c.used} used · {c.neverUsed} never used
                </>
              ) : null}
              {c.unlocated > 0 ? <> · {c.unlocated} used but not found</> : null}
            </div>
          ) : null}
          {subagentsSupported && sub ? (
            <div
              className="tv-skills-card__counts tv-muted"
              title={!sub.usageSignal ? subagentsAgent?.usageNote : undefined}
            >
              {plural(sub.installed, 'subagent')}
              {sub.usageSignal && sub.installed > 0 ? (
                <>
                  {' '}
                  · {sub.used} used · {sub.neverUsed} never used
                </>
              ) : null}
              {sub.unlocated > 0 ? <> · {sub.unlocated} used but not defined</> : null}
              {!sub.usageSignal ? <> · usage unavailable</> : null}
            </div>
          ) : null}
          {mcp ? (
            <div className="tv-skills-card__counts tv-muted">{plural(mcp.length, 'MCP server')}</div>
          ) : null}
          {hooks ? (
            <div className="tv-skills-card__counts tv-muted">{plural(hooks.length, 'hook')}</div>
          ) : null}
          {plugins ? (
            <div className="tv-skills-card__counts tv-muted">{plural(countPlugins(plugins), 'plugin')}</div>
          ) : null}
          {skillsSupported && c && c.installed > 0 && c.preview ? (
            <div className="tv-skills-card__preview">
              <span className="tv-skills-card__preview-label">{c.preview.name}</span>
              {c.preview.description ? (
                <span className="tv-skills-card__preview-body">{c.preview.description}</span>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <div className="tv-skills-card__empty tv-muted">
          {label} has no skills, subagents, MCP servers, hooks, or plugins in its home directory.
        </div>
      )}
    </>
  );

  return anySupported ? (
    <Link
      to={`/extensions/${encodeURIComponent(connectorId)}`}
      className="tv-card tv-project-card tv-skills-card"
    >
      {body}
    </Link>
  ) : (
    <div className="tv-card tv-project-card tv-skills-card tv-skills-card--nostore">{body}</div>
  );
}
