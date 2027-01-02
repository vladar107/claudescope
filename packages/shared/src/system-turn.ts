import { isSentMessage, parseAgentReport, type AgentReport } from './agent-report.js';
import type { ThreadItem } from './thread.js';

export interface CodexSessionContext {
  context: string;
  remainder: string;
  kind: 'instructions' | 'environment';
  includesEnvironment: boolean;
}

export function splitCodexSessionContext(text: string): CodexSessionContext | null {
  const leadingWhitespace = text.search(/\S|$/);
  const source = text.slice(leadingWhitespace);
  const instructionsOpen = '<INSTRUCTIONS>';
  const instructionsClose = '</INSTRUCTIONS>';
  const environmentOpen = '<environment_context>';
  const environmentClose = '</environment_context>';

  let end = 0;
  let kind: CodexSessionContext['kind'];
  let includesEnvironment = false;

  if (source.startsWith('# AGENTS.md instructions for ')) {
    const open = source.indexOf(instructionsOpen);
    const close = source.indexOf(instructionsClose, open + instructionsOpen.length);
    if (open < 0 || close < 0) return null;
    end = close + instructionsClose.length;
    kind = 'instructions';

    const gap = source.slice(end).match(/^\s*/)?.[0].length ?? 0;
    const environmentStart = end + gap;
    if (source.startsWith(environmentOpen, environmentStart)) {
      const environmentEnd = source.indexOf(
        environmentClose,
        environmentStart + environmentOpen.length,
      );
      if (environmentEnd < 0) return null;
      end = environmentEnd + environmentClose.length;
      includesEnvironment = true;
    }
  } else if (source.startsWith(environmentOpen)) {
    const close = source.indexOf(environmentClose, environmentOpen.length);
    if (close < 0) return null;
    end = close + environmentClose.length;
    kind = 'environment';
    includesEnvironment = true;
  } else {
    return null;
  }

  const absoluteEnd = leadingWhitespace + end;
  return {
    context: text.slice(0, absoluteEnd).trimEnd(),
    remainder: text.slice(absoluteEnd).trimStart(),
    kind,
    includesEnvironment,
  };
}

export function isInheritedCodexContext(text: string, isSidechain: boolean): boolean {
  return isSidechain && splitCodexSessionContext(text) !== null;
}

const SYSTEM_TURN_TAGS: { tag: string; label: string }[] = [
  { tag: '<task-notification>', label: 'Task notification' },
  { tag: '<system-reminder>', label: 'System reminder' },
  { tag: '<local-command-stdout>', label: 'Command output' },
  { tag: '<local-command-stderr>', label: 'Command output' },
  { tag: '<local-command-caveat>', label: 'Command note' },
  { tag: '<command-name>', label: 'Slash command' },
  { tag: '<command-message>', label: 'Slash command' },
  { tag: '<bash-input>', label: 'Bash input' },
  { tag: '<bash-stdout>', label: 'Bash output' },
  { tag: '<bash-stderr>', label: 'Bash output' },
];

export function classifySystemText(text: string): string | null {
  const trimmed = text.trimStart();
  const hit = SYSTEM_TURN_TAGS.find((t) => trimmed.startsWith(t.tag));
  return hit ? hit.label : null;
}

const HARNESS_TURN_STARTS: { start: string; label: string }[] = [
  { start: 'Stop hook feedback:', label: 'Hook feedback' },
  { start: 'Base directory for this skill:', label: 'Skill instructions' },
  { start: 'The coordinator sent a message', label: 'Message from the coordinator' },
  { start: '[SYSTEM NOTIFICATION', label: 'System notification' },
];

/** The text of a turn that the format marks as the harness's own. */
function classifyHarnessText(text: string): string | null {
  const trimmed = text.trimStart();
  // It describes an image of the turn before it, which can be the user's.
  if (trimmed.startsWith('[Image: ')) return null;
  return HARNESS_TURN_STARTS.find((t) => trimmed.startsWith(t.start))?.label ?? 'Automatic message';
}

export interface SystemTurn {
  label: string;
  /** Set when the turn is a subagent's message. */
  report?: AgentReport;
}

export function turnText(item: ThreadItem): string {
  return item.blocks.map((b) => (b.kind === 'text' ? b.text : '')).join('');
}

/** Null when the turn shows under its own role. */
export function classifySystemTurn(item: ThreadItem): SystemTurn | null {
  const isTextOnly = item.blocks.every((b) => b.kind === 'text');
  if (item.compaction?.isSummaryTurn && isTextOnly) return { label: 'Compaction summary' };
  if (item.role !== 'user') return null;

  const text = turnText(item);
  const isMeta = item.isMeta === true;
  const report = isMeta && isTextOnly ? parseAgentReport(text, isMeta) : null;
  if (report) return { label: 'Message from a subagent', report };

  if (item.blocks.some((b) => b.kind === 'tool' || b.kind === 'attachment')) return null;
  if (isTextOnly && isInheritedCodexContext(text, item.isSidechain)) {
    return { label: 'Inherited parent context' };
  }
  if (isSentMessage(text, isMeta)) return { label: 'Message from another session' };
  const label = classifySystemText(text) ?? (isMeta && isTextOnly ? classifyHarnessText(text) : null);
  return label ? { label } : null;
}
