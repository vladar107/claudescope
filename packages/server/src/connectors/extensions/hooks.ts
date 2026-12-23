import type { ExtensionScope, SkillPlugin } from '@claudescope/shared';
import { num, rec, str } from '../json.js';
import type { HookEntry } from '../types.js';
import { readJsonFile } from './config-files.js';
import { REDACTED, redactArgs, redactCommandLine, sanitizeUrl } from './redact.js';

export interface HookSource {
  scope: ExtensionScope;
  sourcePath: string;
  plugin?: SkillPlugin;
}

function toHook(
  event: string,
  matcher: string,
  handler: Record<string, unknown>,
  commandField: string,
  timeoutSec: number,
  src: HookSource,
): HookEntry {
  const rawUrl = str(handler.url);
  return {
    event,
    ...(matcher ? { matcher } : {}),
    type: str(handler.type) || (commandField ? 'command' : rawUrl ? 'http' : 'unknown'),
    ...(commandField ? { command: redactCommandLine(commandField) } : {}),
    ...(rawUrl ? { url: sanitizeUrl(rawUrl) ?? '•••' } : {}),
    ...(timeoutSec > 0 ? { timeoutSec } : {}),
    scope: src.scope,
    ...(src.plugin ? { plugin: src.plugin } : {}),
    sourcePath: src.sourcePath,
  };
}

export function claudeStyleHooks(eventsMap: unknown, src: HookSource): HookEntry[] {
  const out: HookEntry[] = [];
  for (const [event, groups] of Object.entries(rec(eventsMap))) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      const group = rec(g);
      const matcher = str(group.matcher);
      const handlers = Array.isArray(group.hooks) ? group.hooks : [];
      for (const h of handlers) {
        const handler = rec(h);
        const command = str(handler.command) || str(handler.prompt);
        out.push(toHook(event, matcher, handler, command, num(handler.timeout), src));
      }
    }
  }
  return out;
}

export function copilotHooks(file: unknown, src: HookSource): HookEntry[] {
  const out: HookEntry[] = [];
  for (const [event, handlers] of Object.entries(rec(rec(file).hooks))) {
    if (!Array.isArray(handlers)) continue;
    for (const h of handlers) {
      const handler = rec(h);
      const command = str(handler.bash) || str(handler.command) || str(handler.powershell) || str(handler.exec);
      out.push(toHook(event, str(handler.matcher), handler, command, num(handler.timeoutSec), src));
    }
  }
  return out;
}

export function readClaudeStyleHooksFile(path: string, src: Omit<HookSource, 'sourcePath'>): HookEntry[] {
  const parsed = rec(readJsonFile(path));
  const map = 'hooks' in parsed ? parsed.hooks : parsed;
  return claudeStyleHooks(map, { ...src, sourcePath: path });
}

// Antigravity lists handlers directly under events that take no matcher.
function groupedEvents(events: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(events).map(([event, list]) => [
      event,
      Array.isArray(list) ? list.map((e) => (Array.isArray(rec(e).hooks) ? e : { hooks: [e] })) : list,
    ]),
  );
}

// Keyed by hook name, each holding its events and an optional `enabled`.
export function antigravityHooks(file: unknown, src: HookSource): HookEntry[] {
  return Object.values(rec(file)).flatMap((spec) => {
    const { enabled, ...events } = rec(spec);
    const hooks = claudeStyleHooks(groupedEvents(events), src);
    return enabled === false ? hooks.map((h) => ({ ...h, enabled: false })) : hooks;
  });
}

// https://agent-plugins.org/specification: `{ hooks: { <Event>: [{ command, args }] } }`.
export function agentPluginHooks(file: unknown, src: HookSource): HookEntry[] {
  const out: HookEntry[] = [];
  for (const [event, handlers] of Object.entries(rec(rec(file).hooks))) {
    if (!Array.isArray(handlers)) continue;
    for (const h of handlers) {
      const handler = rec(h);
      const hook = toHook(event, '', handler, str(handler.command), 0, src);
      const args = Array.isArray(handler.args) ? handler.args.filter((a): a is string => typeof a === 'string') : [];
      // Joined only after redaction: a second pass over the joined line would hide harmless arguments.
      out.push(args.length > 0 ? { ...hook, command: [hook.command, ...redactArgs(args).map(quoteArg)].join(' ') } : hook);
    }
  }
  return out;
}

function quoteArg(arg: string): string {
  if (!/[\s"']/.test(arg)) return arg;
  const quote = ["'", '"'].find((q) => !arg.includes(q));
  return quote ? `${quote}${arg}${quote}` : REDACTED;
}

const FREEHAND_HOOK_EVENTS = new Set(['on_session_start', 'pre_bash', 'post_bash', 'post_turn']);

export function freehandHooks(hooksMap: unknown, src: HookSource): HookEntry[] {
  const out: HookEntry[] = [];
  for (const [event, value] of Object.entries(rec(hooksMap))) {
    if (!FREEHAND_HOOK_EVENTS.has(event)) continue;
    for (const entry of Array.isArray(value) ? value : [value]) {
      const handler = typeof entry === 'string' ? {} : rec(entry);
      const command = typeof entry === 'string' ? entry : str(handler.command);
      if (!command.trim()) continue;
      out.push(toHook(event, '', handler, command, num(handler.timeout_s), src));
    }
  }
  return out;
}
