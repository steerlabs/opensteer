export function latestThreadNewsAt(
  thread:
    | {
        readonly latestRunCompletedAt?: string | null | undefined;
        readonly markedUnreadAt?: string | null | undefined;
        readonly latestDirectMessageAt?: string | null | undefined;
      }
    | null
    | undefined,
): string | null {
  const completion = thread?.latestRunCompletedAt ?? null;
  const mark = thread?.markedUnreadAt;
  const message = thread?.latestDirectMessageAt;
  const direct = mark && (!message || mark > message) ? mark : (message ?? null);
  if (completion === null) return direct;
  if (direct === null) return completion;
  return direct > completion ? direct : completion;
}

export function isThreadUnread(
  thread:
    | {
        readonly latestRunCompletedAt?: string | null | undefined;
        readonly markedUnreadAt?: string | null | undefined;
        readonly latestDirectMessageAt?: string | null | undefined;
        readonly lastVisitedAt?: string | null | undefined;
      }
    | null
    | undefined,
): boolean {
  const newsAt = latestThreadNewsAt(thread);
  return newsAt != null && (thread?.lastVisitedAt == null || newsAt > thread.lastVisitedAt);
}

/**
 * Whether a failed Thread's failure has not yet been seen by this reader.
 * Compares only `latestRunCompletedAt` against `lastVisitedAt` (never direct
 * messages or aggregate `unread`). If either timestamp is missing or unparseable,
 * conservatively treats the failure as unseen so a live failure is never hidden.
 */
export function hasUnseenRunFailure(
  thread:
    | {
        readonly status?: string | null | undefined;
        readonly latestRunCompletedAt?: string | null | undefined;
        readonly lastVisitedAt?: string | null | undefined;
      }
    | null
    | undefined,
): boolean {
  if (thread?.status !== "failed") return false;
  if (thread.latestRunCompletedAt == null || thread.lastVisitedAt == null) return true;
  const completedMs = Date.parse(thread.latestRunCompletedAt);
  const visitedMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(completedMs) || Number.isNaN(visitedMs)) return true;
  return completedMs > visitedMs;
}
