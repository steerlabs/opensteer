import {
  conversationComputerId,
  linkOnComputerNetwork,
  offeredPreviewLink,
  pageOpenTarget,
  replyLinkTarget,
  workspaceBrowsers,
  type HostClient,
  type TaskPreviewLink,
} from "@opensteer/client/host";
import { classifyClientFailure } from "@opensteer/client/connections";
import { useCallback } from "react";
import { preconnectPage } from "../../media/media-viewer-registry.js";
import { browserHere } from "../computers/here.js";
import { beginLocalPage, type WorkspaceNavigation } from "./navigation.js";
import { rememberTaskLink } from "./task-link-origin.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * A web page a person followed, from a reply or an app, opens in its input turn where this device
 * would open a new tab; an address on a private network opens on the conversation's computer.
 */
export function openWorkspaceWebLink(
  hostClient: HostClient,
  nav: WorkspaceNavigation,
  url: string,
  hereId: string | null,
  threadId: string | null,
  preview?: (target: TaskPreviewLink) => void,
): void {
  const snapshot = hostClient.getSnapshot();
  const localLink = preview && offeredPreviewLink(snapshot, threadId, url);
  if (localLink && preview) return preview(localLink);
  const conversationRunnerId =
    threadId === null ? null : conversationComputerId(snapshot, threadId);
  const input = replyLinkTarget({
    snapshot,
    here: browserHere(snapshot.machines, hereId, snapshot.deploymentId),
    preference: hostClient.browserPreferences.browserChoice,
    conversationRunnerId,
    url,
  });
  if (!input) {
    nav.showLauncher({ address: url, open: false });
    return;
  }
  const target = pageOpenTarget(input, url, snapshot.machines);
  const local = beginLocalPage(hostClient, target, hereId);
  if (local) {
    rememberTaskLink(hostClient, local, threadId);
    nav.beginPlaceOperation()({ kind: "tab", tabId: local });
    return;
  }
  // The start page opens what is typed on this device, where a conversation's own network isn't.
  const elsewhere = conversationRunnerId !== null && linkOnComputerNetwork(url);
  const show = nav.beginPlaceOperation({ address: url });
  const release = preconnectPage(hostClient, target, hereId);
  void workspaceBrowsers(hostClient)
    .forTarget(target)
    .openTab(target, { typed: true })
    .then(
      (tab) => {
        rememberTaskLink(hostClient, tab.tabId, threadId);
        if (!show.standing()) release?.();
        show({ kind: "tab", tabId: tab.tabId });
      },
      // The start page explains a refusal and offers its way through (a computer, a profile);
      // an outcome it cannot know is never repeated, only kept for the person to send again.
      (error: unknown) => {
        release?.();
        show.launcher({
          address: url,
          open: !elsewhere && classifyClientFailure(error).kind === "rejection",
        });
      },
    );
}

/** New Tab opens the launcher. Only a choice there starts a browser page. */
export function useNewTab() {
  const { nav, selection, startPage } = useWorkspace();
  return useCallback(() => {
    // An agent's app can occupy the launcher slot without a mounted start page.
    if (selection.kind === "launcher" && startPage.focus()) return;
    nav.showLauncher();
  }, [nav, selection, startPage]);
}
