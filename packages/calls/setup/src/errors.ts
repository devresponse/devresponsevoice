// What a log line may say about an error: its name and code, never its message, which can carry a
// caller's number from a database constraint's detail (design 12; core README "Logs and traces").

/** The error's name and, for a database or vendor error, its code. */
export function errorFields(error: unknown): { error: string; code?: string } {
  if (!(error instanceof Error)) return { error: typeof error };
  const code = (error as { code?: unknown; kind?: unknown }).code ?? (error as { kind?: unknown }).kind;
  return typeof code === 'string' ? { error: error.name, code } : { error: error.name };
}

/** 23505: a unique constraint refused the row, such as a second call row for one engine call. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23505';
}
