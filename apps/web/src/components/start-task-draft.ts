import { useCallback, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import type { HostClient } from "@opensteer/client/host";
import { composerDraftKey, composerDrafts, type ComposerDraft } from "./composer-drafts.js";
import { usePopUps } from "./pop-up.js";
import { useOptionalWorkspace } from "./workspace/workspace-context.js";

/** Opens the app's repair draft for the person to finish and send. */
export function useStartTaskFor(
  hostClient: HostClient,
  pluginId: string,
  version: number | undefined,
): (text: string) => void {
  const workspace = useOptionalWorkspace();
  const navigate = useNavigate();
  const location = useLocation();
  const popUps = usePopUps();
  const { deploymentId, user } = hostClient.getSnapshot();
  const userId = user?.id;
  const attempt = useRef<{ dismissFailure?: () => void } | null>(null);

  // A slow save may finish in the sidebar, but never take over a later visit.
  useLayoutEffect(
    () => () => {
      attempt.current?.dismissFailure?.();
      attempt.current = null;
    },
    [deploymentId, userId, pluginId, version, location.key, location.pathname, location.search],
  );

  return useCallback(
    (text: string) => {
      if (attempt.current && !attempt.current.dismissFailure) return;
      attempt.current?.dismissFailure?.();
      const current: { dismissFailure?: () => void } = {};
      attempt.current = current;
      const failed = () => {
        current.dismissFailure = popUps.show(crypto.randomUUID(), {
          tone: "failed",
          title: "Couldn’t save the draft. Try again.",
        });
      };
      if (!deploymentId || !userId || version === undefined) return failed();
      const scope = { deploymentId, userId };
      const untouched = (draft: ComposerDraft) =>
        draft.appRepair?.pluginId === pluginId &&
        draft.appRepair.version === version &&
        draft.appRepair.revision === draft.revision &&
        draft.text === text &&
        draft.files.length === 0 &&
        !draft.quote &&
        !draft.places?.length &&
        !draft.workspaceTarget &&
        !draft.editReserved &&
        !draft.replyScope &&
        !draft.pick &&
        !draft.refusal;

      // A second press after a fast save can still hit the same button.
      const selected = new URLSearchParams(location.search).get("draft");
      if (location.pathname === "/" && selected) {
        const shown = composerDrafts.read(
          composerDraftKey(scope, { kind: "task", draftId: selected }),
        );
        if (shown && untouched(shown)) {
          attempt.current = null;
          workspace?.dock.show();
          return;
        }
      }

      // Done can unmount Share while the first write is pending. Look again under the
      // same lock that saves the draft, including after a local write followed by an abort.
      void composerDrafts
        .transaction((store) => {
          const existing = store.findSavedTask(scope, untouched);
          if (existing) return existing;
          const draftId = crypto.randomUUID();
          const key = composerDraftKey(scope, { kind: "task", draftId });
          const revision = crypto.randomUUID();
          const saved = store.restore(key, {
            text,
            files: [],
            quote: null,
            revision,
            appRepair: { pluginId, version, revision },
            updatedAt: Date.now(),
          });
          return saved ? draftId : null;
        })
        .catch(() => null)
        .then((draftId) => {
          if (attempt.current !== current) return;
          if (!draftId) return failed();
          attempt.current = null;
          if (workspace) {
            workspace.nav.openConversation("/", { draftId });
            workspace.dock.show();
          } else void navigate(`/?draft=${draftId}`);
        });
    },
    [deploymentId, userId, pluginId, version, location, navigate, popUps, workspace],
  );
}
