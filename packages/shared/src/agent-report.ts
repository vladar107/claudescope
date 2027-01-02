export interface AgentReport {
  /** The agent id of the subagent that sent it. */
  from: string;
  text: string;
  /** False for a message sent while the subagent was still at work. */
  isHandBack: boolean;
}

/** Claude Code puts it above a message that another agent or session sent. */
const SENT_MESSAGE = 'Another Claude session sent a message:';
/** One that arrived during a turn has only its tag. */
const SESSION_MESSAGE = '<cross-session-message ';
const OPEN = /^<agent-message from="([^"]+)">/;
const CLOSE = '</agent-message>';
// The harness indents a report below this frame, so a frame at the start of a line is its own.
const FRAME = /^\[Subagent hand-back\].*The report follows:$/m;
const SHORT_FRAME = /^\s*\[Subagent hand-back\]/;

export function isSentMessage(text: string, isMeta: boolean): boolean {
  const source = text.trimStart();
  return isMeta && (source.startsWith(SENT_MESSAGE) || source.startsWith(SESSION_MESSAGE));
}

/** A subagent's message without the notices for the model around it. */
export function parseAgentReport(text: string, isMeta: boolean): AgentReport | null {
  let source = text.trimStart();
  // A user can type or paste the same words, and only `isMeta` tells the two apart.
  if (isMeta && source.startsWith(SENT_MESSAGE)) source = source.slice(SENT_MESSAGE.length).trimStart();
  const open = OPEN.exec(source);
  if (!open) return null;
  const close = source.lastIndexOf(CLOSE);
  const body = source.slice(open[0].length, close < 0 ? undefined : close);
  const frame = FRAME.exec(body);
  const from = open[1]!;
  if (frame) {
    const indented = body.slice(frame.index + frame[0].length);
    return { from, text: indented.replace(/^ {2}/gm, '').replace(/^\s*\n/, '').trimEnd(), isHandBack: true };
  }
  const short = SHORT_FRAME.exec(body);
  return { from, text: body.slice(short?.[0].length ?? 0).trim(), isHandBack: short !== null };
}
