import type { HostClient } from "@opensteer/client/host";
import { useSnapshotSelector } from "@opensteer/client/react";
import { useCallback, useEffect, useMemo } from "react";
import { noDrafts, sameDraftSummary } from "../client/thread-drafts.js";
import { useMobileClient } from "../ui/mobile-client-context.js";

/*
 * What every list of open tasks reads besides the list itself, so Tasks and the drawer read it
 * the same way.
 */

/**
 * Reads Done once a Host that keeps it apart is signed in; the Host client keeps it current from
 * then on.
 */
export function useDoneRead(hostClient: HostClient | null): void {
  useEffect(() => {
    if (hostClient === null) return;
    let asked = false;
    const ask = (): void => {
      const snapshot = hostClient.getSnapshot();
      if (asked || snapshot.quietTasksAvailable !== true || snapshot.session !== "authenticated")
        return;
      asked = true;
      void hostClient.loadDoneTasks().catch(() => undefined);
    };
    ask();
    return hostClient.subscribe(ask);
  }, [hostClient]);
}

/** The tasks with an unsent reply, changing only when a reply appears or clears. */
export function useUnsentReplies(
  deploymentId: string | null,
  userId: string | null,
): ReadonlySet<string> {
  const { drafts } = useMobileClient();
  const source = useMemo(
    () => ({
      subscribe: (listener: () => void) => drafts.subscribeSummary(listener),
      getSnapshot: () => drafts.getSummaryVersion(),
    }),
    [drafts],
  );
  const read = useCallback(
    () =>
      deploymentId === null || userId === null
        ? noDrafts
        : drafts.readDraftSummary(deploymentId, userId),
    [deploymentId, drafts, userId],
  );
  return useSnapshotSelector(source, read, sameDraftSummary).threadIds;
}
