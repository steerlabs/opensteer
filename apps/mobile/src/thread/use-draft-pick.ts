import type { DraftPick } from "@opensteer/client/host";
import type { DraftPickStore } from "@opensteer/client/react";
import { useMemo } from "react";
import type { ThreadDraftStore } from "../client/thread-drafts.js";
import { useDraftVersion } from "./use-draft-version.js";

/** The AI picked in one draft, which the composer and its picker sheet both read and write. */
export function useDraftPick(
  drafts: ThreadDraftStore,
  deploymentId: string,
  userId: string,
  draftKey: string,
): DraftPickStore {
  useDraftVersion(drafts, deploymentId, userId, draftKey);
  const pick = drafts.readDraft(deploymentId, userId, draftKey)?.pick;
  return useMemo(
    () => ({
      pick,
      write: (next: DraftPick | undefined, expected: DraftPick | undefined) =>
        void drafts
          .writePick(deploymentId, userId, draftKey, next, expected)
          // A refused save keeps the pick on screen; the store says the draft is unsaved.
          .catch(() => undefined),
    }),
    [deploymentId, draftKey, drafts, pick, userId],
  );
}
