// Postgres errors this package turns into answers (SQLSTATE codes, PostgreSQL appendix A).

function code(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value = (error as { code?: unknown }).code;
  return typeof value === 'string' ? value : undefined;
}

/** 23505: a unique constraint refused the row; the named one or index, when given. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (code(error) !== '23505') return false;
  return constraint === undefined || (error as { constraint?: unknown }).constraint === constraint;
}

/** 23503: a foreign key refused the change. */
export function isForeignKeyViolation(error: unknown): boolean {
  return code(error) === '23503';
}

/** 23514: a check constraint refused the row. */
export function isCheckViolation(error: unknown): boolean {
  return code(error) === '23514';
}
