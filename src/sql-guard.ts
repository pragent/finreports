/**
 * Validation for the free-form SQL tool. The real protection is the read-only role plus
 * READ ONLY transaction plus statement_timeout; this layer just gives clear errors and
 * enforces a row cap.
 */
export const HARD_MAX_ROWS = 5000;

const ALLOWED_START = /^\s*(SELECT|WITH|EXPLAIN|TABLE|VALUES)\b/i;

/** Remove string literals, quoted identifiers and comments so we can look for `;` safely. */
function stripLiteralsAndComments(sql: string): string {
  return sql
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""')
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "''")
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
}

export type GuardResult =
  | { ok: true; sql: string; wrapped: boolean; limit: number }
  | { ok: false; error: string };

export function guardSql(input: string, maxRows: number): GuardResult {
  const trimmed = input.trim().replace(/;+\s*$/, "");
  if (!trimmed) return { ok: false, error: "Empty query" };
  if (!ALLOWED_START.test(trimmed)) {
    return { ok: false, error: "Only read-only queries are allowed (SELECT, WITH, EXPLAIN, TABLE, VALUES)" };
  }
  if (stripLiteralsAndComments(trimmed).includes(";")) {
    return { ok: false, error: "Only a single statement is allowed" };
  }
  const limit = Math.max(1, Math.min(Math.trunc(maxRows) || 1, HARD_MAX_ROWS));
  if (/^\s*EXPLAIN\b/i.test(trimmed)) {
    return { ok: true, sql: trimmed, wrapped: false, limit };
  }
  // Newline before ')' so a trailing `-- comment` in the user's query can't swallow it.
  return { ok: true, sql: `SELECT * FROM (\n${trimmed}\n) AS _q LIMIT ${limit}`, wrapped: true, limit };
}
