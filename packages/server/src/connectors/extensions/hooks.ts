import type { ExtensionScope, SkillPlugin } from '@claudescope/shared';
import { num, rec, str } from '../json.js';
import type { HookEntry } from '../types.js';
import { readJsonFile } from './config-files.js';
import { redactCommandLine, sanitizeUrl } from './redact.js';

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
