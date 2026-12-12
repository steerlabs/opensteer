import type { ReferenceDestination } from "@opensteer/client/references";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  StackActions,
  type NavigationContainerRef,
  type NavigationState,
} from "@react-navigation/native";
import { tabRoute } from "../browser/surface-route.js";
import type { RootParamList } from "../navigation.js";

type Navigator = Pick<NavigationContainerRef<RootParamList>, "dispatch" | "goBack" | "navigate"> & {
  getState(): NavigationState | undefined;
};

/** Links and the live workspace open the same resolved object on the same Deployment. */
export function openReferenceDestination(
  navigation: Navigator,
  deploymentId: string,
  threadId: string | null,
  destination: ReferenceDestination,
): boolean {
  // Go back to the conversation when it is just underneath the screen in front.
  function openThread(id: string): boolean {
    const state = navigation.getState();
    const same = (route: { name: string; params?: object | undefined } | undefined) =>
      route?.name === "Thread" &&
      isRecord(route.params) &&
      route.params["threadId"] === id &&
      route.params["deploymentId"] === deploymentId;
    if (state === undefined || same(state.routes[state.index])) return false;
    if (same(state.routes[state.index - 1])) navigation.goBack();
    else navigation.dispatch(StackActions.push("Thread", { deploymentId, threadId: id }));
    return true;
  }
  switch (destination.kind) {
    case "task":
      return openThread(destination.threadId);
    case "message":
      if (destination.location === "input-queue") return openThread(destination.threadId);
      navigation.dispatch(
        StackActions.push("Thread", {
          deploymentId,
          messageId: destination.messageId,
          threadId: destination.threadId,
        }),
      );
      break;
    case "request":
      navigation.navigate("RequestSheet", {
        deploymentId,
        opened: "reference",
        requestId: destination.requestId,
        ...(destination.threadId ? { threadId: destination.threadId } : {}),
      });
      break;
    case "run":
      navigation.navigate("ConversationActivity", {
        anchorMessageId: destination.anchorMessageId,
        deploymentId,
        runId: destination.runId,
        threadId: destination.threadId,
      });
      break;
    case "automation":
      navigation.dispatch(
        StackActions.push("Schedule", { deploymentId, triggerId: destination.triggerId }),
      );
      break;
    case "computer":
      navigation.dispatch(
        StackActions.push("SettingsDeviceDetail", {
          deploymentId,
          machineId: destination.runnerId,
        }),
      );
      break;
    case "tab":
      navigation.dispatch(
        StackActions.push(
          "WorkspaceBrowser",
          tabRoute(deploymentId, destination.tabId, threadId ?? undefined),
        ),
      );
      break;
    case "attachment":
      navigation.navigate("FileViewer", {
        deploymentId,
        source: { attachmentId: destination.attachmentId, kind: "attachment" },
        threadId: null,
      });
      break;
  }
  return true;
}
