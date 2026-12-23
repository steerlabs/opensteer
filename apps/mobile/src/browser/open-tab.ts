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
import { rememberOpener } from "./popup-openers.js";
import { preconnectRemotePageMedia } from "./preconnect-remote-page-media.js";
import { tabRoute } from "./surface-route.js";

export { preconnectRemotePageMedia };

let openings = 0;
export type OpeningTabRoute = { deploymentId: string; address: string; openingId: number };

/**
 * The opening screen stands in for the tab until the Host answers, and the
 * answer settles that screen wherever it now sits in the stack: a screen the
 * person covered is still theirs to come back to, one they left is not. A page
 * in front stays instead, until the new tab exists and takes its place. Once the
 * person has gone on from that page, the new tab is only in Tabs.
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
  const { hostClient, openerTabId } = input;
  const destination = (tabId: TabId) => {
    // Back on its first page closes it and returns to the page its link was on.
    if (openerTabId) rememberOpener(hostClient, tabId, openerTabId, { popup: false });
    return tabRoute(input.deploymentId, tabId, input.threadId);
  };
  const browser = workspaceBrowsers(hostClient).forTarget(input.target);
  const target = browser.hosted ? input.target : withOpeningViewport(input.target, input.viewport);
  const local = browser.hosted
    ? null
    : openOnPhone(hostClient, target, openerTabId ? { openerTabId } : undefined);
  if (local) {
    navigation.dispatch(StackActions.push("WorkspaceBrowser", destination(local.tabId)));
    await local.opened.catch(input.failed);
    return;
  }
  const preconnect = () =>
    preconnectRemotePageMedia(
      hostClient,
      target,
      input.localMachineId === undefined ? undefined : { localMachineId: input.localMachineId },
    );
  const inFront = () => {
    const state = navigation.getState();
    return state?.routes[state.index];
  };
  const front = inFront();
  // Without a page in front, HostedLaunch supplies a hosted browser's temporary visible WebView.
  if (browser.hosted || front?.name === "WorkspaceBrowser") {
    try {
      if (!browser.hosted) preconnect();
      const tab = await browser.openTab(target);
      if (navigation.isFocused() && inFront()?.params === front?.params)
        navigation.dispatch(StackActions.push("WorkspaceBrowser", destination(tab.tabId)));
    } catch (error) {
      input.failed(error);
    }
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
    preconnect();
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
