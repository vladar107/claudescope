export const CODEX_GUARDIAN_REJECTION = 'This action was rejected due to unacceptable risk.';
const CODEX_USER_REJECTIONS: readonly string[] = ['exec command rejected by user', 'patch rejected by user'];

export function isCodexRefusalOutput(output: string): boolean {
  const text = output.trim();
  return text.startsWith(CODEX_GUARDIAN_REJECTION) || CODEX_USER_REJECTIONS.includes(text);
}

const PREFIX_RE =
  String.raw`^(Script failed\nWall time:? [^\n]*\nOutput:\n?([\s\S]*\n)?Script error:\n(\w+ failed for ` +
  '`' +
  String.raw`[\s\S]*` +
  '`' +
  String.raw`: CreateProcess \{ message: "Rejected\(\\"|))?`;
const GUARDIAN_RE = PREFIX_RE + String.raw`This action was rejected due to unacceptable risk\.`;
const REVIEW_FAILED_RE = String.raw`unacceptable risk\.[\\n\s]*Reason: Automatic approval review failed`;
const USER_RE = PREFIX_RE + String.raw`(exec command |patch )?rejected by user(\\"|\n|$)`;

export function codexRefusalKindSql(textExpr: string): string {
  const t = `ltrim(${textExpr})`;
  return `CASE
    WHEN regexp_matches(${t}, '${GUARDIAN_RE}') THEN
      CASE WHEN regexp_matches(${t}, '${REVIEW_FAILED_RE}') THEN 'auto review failure' ELSE 'auto review' END
    WHEN regexp_matches(${t}, '${USER_RE}') THEN 'user'
  END`;
}
