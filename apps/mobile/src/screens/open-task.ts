import type { HostClient } from "@opensteer/client/host";
import type { WorkOwner } from "@opensteer/core";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useCallback, useMemo } from "react";
import { newTaskDraftKey } from "../client/thread-drafts.js";
import { homeDraftId } from "../home/home-draft.js";
import { threadReturn } from "../navigation-state.js";
import { enterTopLevel, placeTarget } from "../top-level.js";
import { useMobileClient } from "../ui/mobile-client-context.js";

/**
 * A Deployment's task, from a page about something it works on. One of its Threads is pushed,
 * or popped back to when it is already beneath, so Back never leads into the same task twice. A
 * new task is Home's: its words become Home's one draft and the stack returns to Home. Work a
 * connected agent does is its own (`openOwner`): it opens that agent's view, never a task.
 */
export function useOpenTask(
  deploymentId: string | null,
  hostClient: HostClient | null,
): {
  readonly openThread: (threadId: string) => void;
  /** A task's conversation, or a connected agent's own view. */
  readonly openOwner: (owner: WorkOwner) => void;
  /** Home, with `text` as its new task's words. */
  readonly openNewTask: (text: string) => Promise<void>;
} {
  const navigation = useNavigation();
  const drafts = useMobileClient().drafts;
  const openThread = useCallback(
    (threadId: string) => {
      if (deploymentId === null) return;
      const destination = { deploymentId, threadId };
      navigation.dispatch(
        threadReturn(navigation.getState()?.routes ?? [], destination) === "pop-to"
          ? StackActions.popTo("Thread", destination)
          : StackActions.push("Thread", destination),
      );
    },
    [deploymentId, navigation],
  );
  const openNewTask = useCallback(
    async (text: string) => {
      if (deploymentId === null || hostClient === null) return;
      const userId = hostClient.getSnapshot().user?.id;
      if (userId === undefined) return;
      await drafts.writeDraft(deploymentId, userId, newTaskDraftKey(homeDraftId), text);
      enterTopLevel(navigation, placeTarget("NewTask", deploymentId));
    },
    [deploymentId, drafts, hostClient, navigation],
  );
  const openOwner = useCallback(
    (owner: WorkOwner) => {
      if (owner.kind === "task") openThread(owner.threadId);
      else if (deploymentId !== null)
        navigation.dispatch(
          StackActions.push("AgentView", { deploymentId, connectionId: owner.connectionId }),
        );
    },
    [deploymentId, navigation, openThread],
  );
  return useMemo(
    () => ({ openNewTask, openOwner, openThread }),
    [openNewTask, openOwner, openThread],
  );
}
