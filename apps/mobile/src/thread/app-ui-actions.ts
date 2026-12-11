import type { HostClient } from "@opensteer/client/host";
import { normalizeThreadFolder, type TabId } from "@opensteer/core";
import type { AppUiAction } from "@opensteer/shared/appSdk";
import { useNavigation } from "@react-navigation/native";
import { useCallback } from "react";
import { tabRoute } from "../browser/surface-route.js";
import { newTaskDraftKey } from "../client/thread-drafts.js";
import { homeDraftId } from "../home/home-draft.js";
import { askRoute } from "../screens/open-ask.js";
import { useMobileClient } from "../ui/mobile-client-context.js";

/** Maps allowlisted `window.opensteer.ui` actions from an app WebView onto native mobile screens. */
export function useAppUiActionHandler(
  deploymentId: string,
  hostClient: HostClient | null,
): (action: AppUiAction) => void {
  const navigation = useNavigation();
  const { drafts } = useMobileClient();
  return useCallback(
    (action: AppUiAction) => {
      // Never act when this screen is not focused (e.g. a Home WebView mounted behind another screen).
      if (typeof navigation.isFocused === "function" && !navigation.isFocused()) return;
      const navigateTo = (name: string, params: Record<string, unknown>) => {
        // Use NAVIGATE rather than PUSH so an app cannot stack unbounded screens over Home.
        navigation.dispatch({ type: "NAVIGATE", payload: { name, params } });
      };
      if (action.action === "navigate") {
        const target = action.target;
        if ("taskId" in target) {
          navigateTo("Thread", { deploymentId, threadId: target.taskId });
        } else if ("tabId" in target) {
          navigateTo("WorkspaceBrowser", tabRoute(deploymentId, target.tabId as TabId));
        } else if ("appId" in target && hostClient) {
          // The page SDK names a plugin with a page by its `appId`, which is the plugin's ID.
          const pluginId = target.appId;
          if (typeof pluginId !== "string" || pluginId.length === 0 || pluginId.length > 200)
            return;
          for (const tab of hostClient.getSnapshot().tabs.rows.values()) {
            if (tab.kind === "plugin" && tab.pluginId === pluginId) {
              navigateTo("WorkspaceBrowser", tabRoute(deploymentId, tab.tabId));
              return;
            }
          }
          void hostClient
            .openTab({ kind: "plugin", pluginId })
            .then((tab) => {
              if (typeof navigation.isFocused === "function" && !navigation.isFocused()) return;
              navigateTo("WorkspaceBrowser", tabRoute(deploymentId, tab.tabId));
            })
            .catch(() => undefined);
        } else if ("path" in target && target.path === "/") {
          navigateTo("Home", { deploymentId, compose: undefined, folder: undefined });
        }
        return;
      }
      if (action.action === "open-request" && hostClient) {
        const found = hostClient
          .getSnapshot()
          .waitingRequests.find((item) => item.request.id === action.requestId);
        if (!found) return;
        const threadId = found.presentation?.threadId ?? found.request.originatingThreadId;
        if (threadId) {
          navigateTo("Thread", { deploymentId, threadId });
          return;
        }
        // An ask no task made: a connected agent's in its view, the Home's own in its sheet.
        const route = askRoute(deploymentId, found.request);
        navigateTo(route.name, route.params);
        return;
      }
      if (action.action === "draft-message") {
        const userId = hostClient?.getSnapshot().user?.id ?? null;
        const draftKey = action.taskId ?? newTaskDraftKey(homeDraftId);
        if (userId && action.text.trim()) {
          const existing = drafts.readDraft(deploymentId, userId, draftKey)?.text ?? "";
          const next = existing.trim() ? `${existing}\n\n${action.text}` : action.text;
          void drafts.writeDraft(deploymentId, userId, draftKey, next).catch(() => undefined);
        }
        if (action.taskId) {
          navigateTo("Thread", { deploymentId, threadId: action.taskId });
        } else {
          const folder = action.folder ? normalizeThreadFolder(action.folder) : null;
          navigateTo("Home", {
            deploymentId,
            compose: true,
            ...(folder ? { folder } : { folder: undefined }),
          });
        }
      }
    },
    [deploymentId, drafts, hostClient, navigation],
  );
}
