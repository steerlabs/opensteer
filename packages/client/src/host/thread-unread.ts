export function latestThreadNewsAt(
  thread:
    | {
        readonly latestRunCompletedAt?: string | null | undefined;
        readonly latestDirectMessageAt?: string | null | undefined;
      }
    | null
    | undefined,
): string | null {
  const completion = thread?.latestRunCompletedAt ?? null;
  const direct = thread?.latestDirectMessageAt ?? null;
  if (completion === null) return direct;
  if (direct === null) return completion;
  return direct > completion ? direct : completion;
}

export function isThreadUnread(
  thread:
    | {
        readonly latestRunCompletedAt?: string | null | undefined;
        readonly latestDirectMessageAt?: string | null | undefined;
        readonly lastVisitedAt?: string | null | undefined;
      }
    | null
    | undefined,
): boolean {
  const newsAt = latestThreadNewsAt(thread);
  return newsAt != null && (thread?.lastVisitedAt == null || newsAt > thread.lastVisitedAt);
}
