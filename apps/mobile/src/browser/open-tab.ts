import { workspaceBrowsers, type HostClient } from "@opensteer/client/host";
import type { TabId, TabTarget } from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  StackActions,
  type NavigationProp,
  type NavigationState,
  type ParamListBase,
} from "@react-navigation/native";
import { withOpeningViewport } from "./browser-viewport.js";
import { openOnPhone } from "./local-tabs.js";
import { preconnectRemotePageMedia } from "./preconnect-remote-page-media.js";
import { tabRoute } from "./surface-route.js";

export { preconnectRemotePageMedia };

let openings = 0;
export type OpeningTabRoute = { deploymentId: string; address: string; openingId: number };

/**
 * The opening screen stands in for the tab until the Host answers, and the
 * answer settles that screen wherever it now sits in the stack: a screen the
 * person covered is still theirs to come back to, one they left is not.
 */
export async function openMobileTab(input: {
  navigation: Omit<NavigationProp<ParamListBase>, "getState"> & {
    getState(): NavigationState | undefined;
  };
  hostClient: HostClient;
  deploymentId: string;
  target: TabTarget;
  address: string;
  threadId?: string;
  openerTabId?: TabId;
  viewport?: { width: number; height: number };
  localMachineId?: string | null;
  failed: (error: unknown) => void;
}): Promise<void> {
  const { navigation } = input;
  // A blank page should be ready for typing as soon as it opens on either browser.
  const destination = (tabId: TabId) => ({
    ...tabRoute(input.deploymentId, tabId, input.threadId),
    ...(input.address === "about:blank" ? { editAddress: true, arrival: "new-tab" as const } : {}),
  });
  const browser = workspaceBrowsers(input.hostClient).forTarget(input.target);
  if (browser.hosted) {
    // Keep an existing person frame on screen until the creation is confirmed.
    // Without one, HostedLaunch supplies the temporary visible WebView.
    try {
      const tab = await browser.openTab(input.target);
      navigation.dispatch(StackActions.push("WorkspaceBrowser", destination(tab.tabId)));
    } catch (error) {
      input.failed(error);
    }
    return;
  }
  const target = withOpeningViewport(input.target, input.viewport);
  const local = openOnPhone(
    input.hostClient,
    target,
    input.openerTabId ? { openerTabId: input.openerTabId } : undefined,
  );
  if (local) {
    navigation.dispatch(StackActions.push("WorkspaceBrowser", destination(local.tabId)));
    await local.opened.catch(input.failed);
    return;
  }
  const openingId = ++openings;
  navigation.dispatch(
    StackActions.push("OpeningTab", {
      deploymentId: input.deploymentId,
      address: input.address,
      openingId,
    }),
  );
  const opening = () => {
    const state = navigation.getState();
    const route = state?.routes.find(
      (candidate) =>
        candidate.name === "OpeningTab" &&
        isRecord(candidate.params) &&
        candidate.params["openingId"] === openingId,
    );
    return state && route ? { source: route.key, target: state.key } : null;
  };
  let tab: Awaited<ReturnType<HostClient["openTab"]>>;
  try {
    preconnectRemotePageMedia(
      input.hostClient,
      target,
      input.localMachineId === undefined ? undefined : { localMachineId: input.localMachineId },
    );
    tab = await browser.openTab(target);
  } catch (error) {
    const pending = opening();
    if (!pending) return;
    navigation.dispatch({ ...StackActions.pop(), ...pending });
    input.failed(error);
    return;
  }
  const pending = opening();
  if (pending) {
    navigation.dispatch({
      ...StackActions.replace("WorkspaceBrowser", destination(tab.tabId)),
      ...pending,
    });
  }
}
