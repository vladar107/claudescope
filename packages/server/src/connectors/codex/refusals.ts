/**
 * Codex's refused tool calls. A refused call is answered with the refusal
 * text alone (no exit code, no `is_error`): the auto-review (guardian)
 * verdict, or the user's "no" to an exec command or a patch (Codex's
 * `tools/events.rs`). Inside the JavaScript `exec` wrapper the refusal fails
 * the script instead, quoted after its `Script error:` line, and nested in a
 * `CreateProcess { message: "Rejected(\"…` debug string when a nested tool
 * call was the one refused.
 */

export const CODEX_GUARDIAN_REJECTION = 'This action was rejected due to unacceptable risk.';
const CODEX_USER_REJECTIONS: readonly string[] = ['exec command rejected by user', 'patch rejected by user'];

/** True for a bare refusal answer, which carries no other failure signal. */
export function isCodexRefusalOutput(output: string): boolean {
  const text = output.trim();
  return text.startsWith(CODEX_GUARDIAN_REJECTION) || CODEX_USER_REJECTIONS.includes(text);
}

/**
 * What may precede a refusal: the failed-script envelope, any output the
 * script printed before it failed, and the debug wrapper of a refused nested
 * call, which quotes Codex's raw rejection message.
 */
const PREFIX_RE =
  String.raw`^(Script failed\nWall time:? [^\n]*\nOutput:\n?([\s\S]*\n)?Script error:\n(\w+ failed for ` +
  '`' +
  String.raw`[\s\S]*` +
  '`' +
  String.raw`: CreateProcess \{ message: "Rejected\(\\"|))?`;
const GUARDIAN_RE = PREFIX_RE + String.raw`This action was rejected due to unacceptable risk\.`;
const REVIEW_FAILED_RE = String.raw`unacceptable risk\.[\\n\s]*Reason: Automatic approval review failed`;
const USER_RE = PREFIX_RE + String.raw`(exec command |patch )?rejected by user(\\"|\n|$)`;

/** `refusalKindSql` for Codex: `auto review`, `auto review failure` (the review itself didn't run), or `user`. */
export function codexRefusalKindSql(textExpr: string): string {
  const t = `ltrim(${textExpr})`;
  return `CASE
    WHEN regexp_matches(${t}, '${GUARDIAN_RE}') THEN
      CASE WHEN regexp_matches(${t}, '${REVIEW_FAILED_RE}') THEN 'auto review failure' ELSE 'auto review' END
    WHEN regexp_matches(${t}, '${USER_RE}') THEN 'user'
  END`;
}
