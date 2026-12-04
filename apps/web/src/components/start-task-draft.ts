import { useCallback } from "react";
import { useNavigate } from "react-router";
import type { HostClient } from "@opensteer/client/host";
import { composerDraftKeyFor, composerDrafts, homeDraftId } from "./composer-drafts.js";
import { useOptionalWorkspace } from "./workspace/workspace-context.js";

/** Opens Home with these words in its draft, for the person to finish and send. */
export function useStartTaskFor(hostClient: HostClient): (text: string) => void {
  const nav = useOptionalWorkspace()?.nav;
  const navigate = useNavigate();
  const snapshot = hostClient.getSnapshot();
  const { deploymentId } = snapshot;
  const userId = snapshot.user?.id;
  return useCallback(
    (text: string) => {
      const key = composerDraftKeyFor(deploymentId, userId, { kind: "task", draftId: homeDraftId });
      void (key ? composerDrafts.update(key, { text }) : Promise.resolve(true)).then(() => {
        if (nav) nav.openConversation("/");
        else void navigate("/");
      });
    },
    [deploymentId, nav, navigate, userId],
  );
}
