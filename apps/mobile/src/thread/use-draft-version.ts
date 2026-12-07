import { useMemo, useSyncExternalStore } from "react";
import { threadDraftKey, type ThreadDraftStore } from "../client/thread-drafts.js";

export function useDraftVersion(
  drafts: ThreadDraftStore,
  deploymentId: string,
  userId: string,
  draftKey: string,
): number {
  const key = threadDraftKey(deploymentId, userId, draftKey);
  const source = useMemo(
    () => ({
      subscribe: (listener: () => void) => drafts.subscribeKey(key, listener),
      read: () => drafts.getKeyVersion(key),
    }),
    [drafts, key],
  );
  return useSyncExternalStore(source.subscribe, source.read, source.read);
}
