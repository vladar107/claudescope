import { parseAgentReport, type ToolInteraction } from '@claudescope/shared';
import type { InterAgentCall, InterAgentNotice, InterAgentSignals } from '../types.js';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

function fromToolCall(name: string, input: unknown): InterAgentCall | null {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  switch (name) {
    case 'SendMessage': {
      const text = str(args.message);
      return { kind: 'message', target: str(args.to), ...(text ? { text } : {}) };
    }
    case 'TaskOutput':
      return { kind: 'wait', target: str(args.task_id) };
    case 'TaskStop':
      return { kind: 'stop', target: str(args.task_id) };
    default:
      return null;
  }
}

function tag(text: string, name: string): string | undefined {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text);
  return m?.[1]?.trim() || undefined;
}

function fromUserText(text: string, isMeta: boolean): InterAgentNotice | null {
  const t = text.trimStart();
  if (t.startsWith('<task-notification>')) {
    const from = tag(t, 'task-id');
    if (!from) return null;
    const status = tag(t, 'status');
    const body = tag(t, 'summary') ?? tag(t, 'result');
    return { kind: 'notification', from, ...(status ? { status } : {}), ...(body ? { text: body } : {}) };
  }
  const report = parseAgentReport(t, isMeta);
  // The call that sent any other message is listed already.
  if (!report?.isHandBack) return null;
  return { kind: 'result', from: report.from, ...(report.text ? { text: report.text } : {}) };
}

// Not parsed as JSON, because a reminder for the model can follow the answer.
const DELIVERED = /^\s*\{\s*"success"\s*:\s*true\b/;

function handBack(tool: ToolInteraction): { text?: string } | null {
  if (tool.name !== 'SubagentHandback' || !tool.result || tool.result.isError) return null;
  const answer = tool.result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  if (!DELIVERED.test(answer)) return null;
  const text = str((tool.input as { message?: unknown } | null)?.message);
  return { ...(text ? { text } : {}) };
}

const NOT_THE_REPORT = /^(?:Async agent launched|This agent's report was delivered to you as a message)/i;

function isAsyncLaunch(input: unknown, resultText: string): boolean {
  const flag = (input as { run_in_background?: unknown } | null)?.run_in_background;
  return flag === true || flag === 'true' || NOT_THE_REPORT.test(resultText.trim());
}

export const claudeInterAgentSignals: InterAgentSignals = {
  fromToolCall,
  fromUserText,
  handBack,
  isAsyncLaunch,
};
