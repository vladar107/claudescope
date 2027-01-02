import { rec, str } from '../json.js';

export const ATTACHMENT_COLUMN = `attachment:'STRUCT("type" VARCHAR, prompt JSON, forwardedIntent JSON)'`;

// A record with `forwardedIntent` repeats what the user told the parent, as background for a new subagent.
export const IS_QUEUED_PROMPT = `COALESCE(type = 'attachment' AND attachment."type" = 'queued_command'
  AND json_type(attachment.prompt) IN ('VARCHAR', 'ARRAY')
  AND COALESCE(json_type(attachment.forwardedIntent), 'NULL') = 'NULL', FALSE)`;

export const QUEUED_MESSAGE = `json_object('role', 'user', 'content', attachment.prompt)`;

/**
 * A message that arrived while Claude worked, as the user record that it would have been between two turns.
 * Any other record is returned as it is. `IS_QUEUED_PROMPT` is the same rule for the index.
 * The record holds the time when the message was sent. `previousTime`, that of the record before it, moves it to
 * the place where Claude received it.
 */
export function queuedPromptAsUser(record: unknown, previousTime = ''): unknown {
  // `rendered` repeats the prompt with notices for the model.
  const { attachment, rendered, renderedInHumanTurn, ...envelope } = rec(record);
  const { type, prompt, isMeta, origin, forwardedIntent } = rec(attachment);
  if (envelope.type !== 'attachment' || type !== 'queued_command' || forwardedIntent != null) return record;
  if (typeof prompt !== 'string' && !Array.isArray(prompt)) return record;
  // An automatic continuation has no `isMeta` here, unlike its user record between two turns.
  const sender = str(rec(origin).kind);
  const isAutomatic = isMeta === true || (sender !== '' && sender !== 'human');
  return {
    ...envelope,
    type: 'user',
    ...(str(envelope.timestamp) < previousTime ? { timestamp: previousTime } : {}),
    message: { role: 'user', content: prompt },
    ...(isAutomatic ? { isMeta: true } : {}),
  };
}
