// Tuned on real sessions, see docs/plans/0164-corrections-report.md: measure again before a phrase is added.
const LEAD_IN = String.raw`(?:(?:\[image[^\]]*\]|hey|ok|okay|well|but|and|wait|stop|oh|hm+|no|nope)[\s,.!…-]+)*`;

const OBJECTION = new RegExp(
  `^${LEAD_IN}(${[
    `i (?:already |just )?(?:said|told you|asked (?:for|you|only|to)|meant|mean|didn['’]?t (?:ask|say|mean|want)|did not (?:ask|say|mean|want)|never (?:asked|said))`,
    `why (?:did|do|are|have|would|didn['’]?t|don['’]?t|aren['’]?t|haven['’]?t) you`,
    `you (?:forgot|missed|broke|ignored|misunderstood|didn['’]?t|did not|should(?:n['’]?t| not| have)|weren['’]?t (?:asked|supposed))`,
    `(?:it|that|this)(?:['’]?s| is) (?:not|wrong|incorrect)`,
    'wrong|incorrect',
    'not (?:what|like (?:that|this)|this|that)',
    'what are you doing',
  ].join('|')})\\b`,
  'i',
);

// These also open an answer to a question of the agent, so they count only when it asked none.
const REFUSAL =
  /^(?:(?:hey|ok|okay|well|but|and|wait|oh|hm+)[\s,.!…-]+)*((?:no|nope)\s*[,.!]+(?=\s*\S)|(?:don['’]?t|do not|never)\b(?! (?:forget|worry|need|understand|know|see|think|mind|you think)\b))/i;

/** The words that mark a user turn as a correction of the agent, without a lead-in such as "ok,", or null. */
export function correctionPhrase(text: string, agentAsked: boolean): string | null {
  const turn = text.trimStart();
  const match = OBJECTION.exec(turn) ?? (agentAsked ? null : REFUSAL.exec(turn));
  return match ? match[1]!.replace(/[\s,.!]+$/, '') : null;
}
