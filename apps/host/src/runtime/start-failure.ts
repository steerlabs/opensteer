/**
 * What a Host that could not start leaves in its log, its own last words. An error's stack leaves out
 * what caused it, and "Database migration failed at 0201_example" alone tells nobody what to repair.
 */
export function startFailure(error: unknown): string {
  const lines = [error instanceof Error ? (error.stack ?? error.message) : String(error)];
  const seen = new Set([error]);
  let cause = error instanceof Error ? error.cause : undefined;
  while (cause !== undefined && !seen.has(cause)) {
    seen.add(cause);
    lines.push(`Caused by: ${String(cause)}`);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines.join("\n");
}
