export type PgError = { code: string; constraint?: string; column?: string; message?: string };

/** The database error inside `error`, however deeply the query library wrapped it. */
export function pgError(error: unknown): PgError | null {
  const text = (value: unknown) => typeof value === "string" ? value : undefined;
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; constraint?: unknown; column?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.code === "string") {
      return {
        code: candidate.code, constraint: text(candidate.constraint),
        column: text(candidate.column), message: text(candidate.message),
      };
    }
    current = candidate.cause;
  }
  return null;
}

export function pgErrorInfo(error: unknown): { code: string; constraint?: string } | null {
  const found = pgError(error);
  return found && { code: found.code, constraint: found.constraint };
}
