import { CREDENTIAL_ROOM, cutRedacted, dropCutCredential, redactCredentials } from '@claudescope/shared';

const MAX_LABEL = 80;
const READ_LENGTH = MAX_LABEL + CREDENTIAL_ROOM;

/** The first line of a subagent's prompt, for a run that records no description. */
export function subagentLabel(prompt: string): string {
  const text = prompt.trim();
  const read = text.length <= READ_LENGTH ? text : dropCutCredential(text.slice(0, READ_LENGTH));
  const line = redactCredentials(read).split('\n')[0]!.trim();
  return line.length > MAX_LABEL ? `${cutRedacted(line, MAX_LABEL)}…` : line;
}
