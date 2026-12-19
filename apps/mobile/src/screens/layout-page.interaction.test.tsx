// @vitest-environment happy-dom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { HostClient, TabsClient } from "@opensteer/client/host";
import { MockHostClient, mockIphoneRunnerId } from "@opensteer/client/mock";
import { phoneScreensAppId } from "@opensteer/protocol";
import type { WebViewProps } from "react-native-webview";

/*
 * Where a link opens from a page of the Home's phone layout (one of its screens, or a plugin's
 * page a row opened). What can go wrong: it opens in an Opensteer tab, on this phone or a
 * conversation's computer, because a conversation or a phone that can browse was on screen
 * before; a layout's page stands in no conversation, so the system's browser opens it, as a
 * row's own link does.
 */

const linking = vi.hoisted(() => ({ openURL: vi.fn(async () => undefined) }));
const webViews = vi.hoisted(() => [] as WebViewProps[]);
const attached = vi.hoisted(() => ({ host: null as HostClient | null }));
const screens = "app_44444444-4444-4444-8444-444444444444";

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Linking: linking,
  Platform: { OS: "android", Version: 36, isPad: false, select: () => undefined },
  Pressable: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  StyleSheet: { create: <T,>(styles: T) => styles, absoluteFill: {}, hairlineWidth: 1 },
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: WebViewProps) => {
    webViews.push(props);
    return null;
  },
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: (props: { children?: ReactNode }) => <div>{props.children}</div> },
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: unknown) => ({ value }),
  withTiming: (value: unknown) => value,
}));
vi.mock("@opensteer/client/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opensteer/client/react")>()),
  useAppView: () => ({
    view: { title: "Thread", url: "https://key.apps.example.test:8443/thread?row=t1" },
    failed: false,
    reason: null,
    retry: () => undefined,
  }),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params: unknown) => ({ type: "PUSH", name, params }),
    replace: (name: string, params: unknown) => ({ type: "REPLACE", name, params }),
  },
  useIsFocused: () => true,
  useNavigation: () => ({
    canGoBack: () => true,
    dispatch: vi.fn(),
    getState: () => ({ index: 0, routes: [] }),
    goBack: vi.fn(),
    isFocused: () => true,
  }),
}));
vi.mock("@expo/ui/community/menu", () => ({ MenuView: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  monoFontFamily: "Menlo",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => attached.host,
}));
vi.mock("../thread/app-ui-actions.js", () => ({ useAppUiActionHandler: () => vi.fn() }));
vi.mock("../layout/phone-interface.js", () => ({
  usePhoneInterface: () => ({ data: { kind: "layout", screens } }),
}));

import type { IphoneAppsController } from "../iphone-apps/controller.js";
import { IphoneAppsProvider } from "../iphone-apps/context.js";
import { ConversationLinksProvider } from "../thread/conversation-links.js";
import { LayoutPageScreen, type LayoutPageParams } from "./layout-page.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  linking.openURL.mockClear();
  webViews.length = 0;
  attached.host = null;
});

/** This phone, enrolled in the Deployment as a computer that can browse. */
function phone(deploymentId: string): IphoneAppsController {
  const state = {
    snapshot: { enrollment: { deploymentId, runnerId: mockIphoneRunnerId, state: "enrolled" } },
  };
  return {
    getState: () => state,
    subscribe: () => () => undefined,
  } as unknown as IphoneAppsController;
}

/** A layout's page, opened while a conversation was on screen around it. */
function layoutPage(pluginId: string) {
  const host = new MockHostClient({ latencyMs: 0 });
  attached.host = host;
  const snapshot = host.getSnapshot();
  const deploymentId = snapshot.deploymentId!;
  const params: LayoutPageParams = { deploymentId, pluginId, path: "/thread?row=t1", title: "T" };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <IphoneAppsProvider controller={phone(deploymentId)}>
        <ConversationLinksProvider
          deploymentId={deploymentId}
          hostClient={host}
          threadId={snapshot.threads[0]!.id}
        >
          <LayoutPageScreen route={{ params } as never} />
        </ConversationLinksProvider>
      </IphoneAppsProvider>,
    ),
  );
  return host;
}

it("opens a link from a layout's screen or a row's plugin page in the system's browser", () => {
  for (const pluginId of [phoneScreensAppId(`uib_${screens.slice(4)}`), "app_1"]) {
    const host = layoutPage(pluginId);
    const open = vi.spyOn(host as unknown as TabsClient, "openTab");
    const view = webViews.at(-1)!;
    // `window.opensteer.ui.openLink` opens a window; so does a link with a target.
    act(() =>
      view.onOpenWindow!({
        nativeEvent: { targetUrl: "https://www.reddit.com/r/opensteer" },
      } as Parameters<NonNullable<WebViewProps["onOpenWindow"]>>[0]),
    );
    expect(linking.openURL).toHaveBeenCalledExactlyOnceWith("https://www.reddit.com/r/opensteer");
    expect(open).not.toHaveBeenCalled();
    linking.openURL.mockClear();
  }
});
