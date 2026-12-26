import { useSnapshotSelector } from "@opensteer/client/react";
import { useCallback, useMemo } from "react";
import { noDrafts, sameDraftSummary } from "../client/thread-drafts.js";
import { useMobileClient } from "../ui/mobile-client-context.js";

/*
 * What every list of open tasks reads besides the list itself, so Tasks and the drawer read it
 * the same way.
 */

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
