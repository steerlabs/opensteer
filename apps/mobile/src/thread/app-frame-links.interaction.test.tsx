// @vitest-environment happy-dom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { TabsClient } from "@opensteer/client/host";
import { MockHostClient, mockIphoneRunnerId } from "@opensteer/client/mock";
import type { WebViewProps } from "react-native-webview";

const linking = vi.hoisted(() => ({ openURL: vi.fn(async () => undefined) }));
const webViews = vi.hoisted(() => [] as WebViewProps[]);
const navigation = vi.hoisted(() => ({
  dispatch: vi.fn(),
  routes: [] as { key: string; name: string; params: Record<string, unknown> }[],
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Modal: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  Alert: { alert: vi.fn() },
  Linking: linking,
  Platform: { OS: "ios", Version: "27.0", isPad: false, select: () => undefined },
  Pressable: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    absoluteFill: {},
    hairlineWidth: 1,
  },
  View: (props: { children?: ReactNode; onTouchStart?: () => void; onTouchEnd?: () => void }) => (
    <div
      data-touch-wrapper={props.onTouchStart ? "true" : undefined}
      onMouseDown={() => props.onTouchStart?.()}
    >
      {props.children}
    </div>
  ),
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
const appView = vi.hoisted(() => ({
  shown: {
    view: { title: "Leads", url: "https://host.test/v1/plugin-pages/app_1/dark/token/" },
    failed: false,
    reason: null,
  } as { view: { title: string; url: string } | null; failed: boolean; reason: string | null },
}));
vi.mock("@opensteer/client/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opensteer/client/react")>()),
  useAppView: () => ({ ...appView.shown, retry: () => undefined }),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    pop: () => ({ type: "POP" }),
    push: (name: string, params: Record<string, unknown>) => ({ type: "PUSH", name, params }),
    replace: (name: string, params: Record<string, unknown>) => ({
      type: "REPLACE",
      name,
      params,
    }),
  },
  useNavigation: () => ({
    dispatch: navigation.dispatch,
    getState: () => ({ index: navigation.routes.length - 1, routes: navigation.routes }),
  }),
}));
vi.mock("@expo/ui/community/menu", () => ({ MenuView: () => null }));
vi.mock("../browser/local-tabs.js", async (actual) => ({
  ...(await actual<typeof import("../browser/local-tabs.js")>()),
  // Whether this phone's own browser is running; its tabs are still the mock Host's.
  useLocalBrowserRunner: () => mockIphoneRunnerId,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  DisplayTitle: (props: { children?: ReactNode }) => <h2>{props.children}</h2>,
  monoFontFamily: "Menlo",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));

import type { IphoneAppsController } from "../iphone-apps/controller.js";
import { IphoneAppsProvider } from "../iphone-apps/context.js";
import { AppFrame, frameSource } from "./app-frame.js";
import { ConversationLinksProvider } from "./conversation-links.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  linking.openURL.mockClear();
  navigation.dispatch.mockReset();
  navigation.routes = [];
  webViews.length = 0;
});

/** This phone, enrolled in the Deployment as the mock world's iPhone. */
function phone(deploymentId: string): IphoneAppsController {
  const state = {
    snapshot: { enrollment: { deploymentId, runnerId: mockIphoneRunnerId, state: "enrolled" } },
  };
  return {
    getState: () => state,
    subscribe: () => () => undefined,
  } as unknown as IphoneAppsController;
}

/** The Home says that it shows a task's own page. */
function offersPreviews(host: MockHostClient) {
  const snapshot = host.getSnapshot();
  vi.spyOn(host, "getSnapshot").mockReturnValue({ ...snapshot, taskPreviewAvailable: true });
}

function app(
  around: "conversation" | "tab" | "nothing",
  onOpen?: () => void,
  home: "mock" | "real" = "mock",
) {
  const host = new MockHostClient({ latencyMs: 0 });
  // A real Home's client has no mock bridge.
  if (home === "real") Object.defineProperty(host, "handleAppBridgeMock", { value: undefined });
  const snapshot = host.getSnapshot();
  const deploymentId = snapshot.deploymentId!;
  const threadId = snapshot.threads[0]!.id;
  const frame = <AppFrame pluginId="app_1" client={host} />;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <IphoneAppsProvider controller={phone(deploymentId)}>
        {around === "nothing" ? (
          frame
        ) : (
          <ConversationLinksProvider
            deploymentId={deploymentId}
            hostClient={host}
            threadId={around === "conversation" ? threadId : undefined}
            onOpen={onOpen}
          >
            {frame}
          </ConversationLinksProvider>
        )}
      </IphoneAppsProvider>,
    ),
  );
  navigation.dispatch.mockImplementation(
    (action: { type: string; name?: string; params?: Record<string, unknown> }) => {
      if (action.type === "PUSH")
        navigation.routes.push({ key: "opening", name: action.name!, params: action.params! });
      if (action.type === "REPLACE")
        navigation.routes.splice(0, 1, {
          key: "tab",
          name: action.name!,
          params: action.params!,
        });
    },
  );
  const view = webViews.at(-1)!;
  return {
    host,
    threadId,
    openWindow: (url: string) =>
      act(() =>
        view.onOpenWindow!({ nativeEvent: { targetUrl: url } } as Parameters<
          NonNullable<WebViewProps["onOpenWindow"]>
        >[0]),
      ),
    follow: (url: string) =>
      act(() => {
        view.onShouldStartLoadWithRequest!({
          url,
          isTopFrame: true,
          navigationType: "click",
        } as Parameters<NonNullable<WebViewProps["onShouldStartLoadWithRequest"]>>[0]);
      }),
  };
}

const tabOpened = () =>
  vi.waitFor(() => {
    if (navigation.routes[0]?.name !== "WorkspaceBrowser") throw new Error("No tab shown yet.");
  });

it("opens a link tapped in a conversation's app where the conversation's own links open", async () => {
  const { host, openWindow, threadId } = app("conversation");
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  openWindow("https://www.linkedin.com/in/someone");
  expect(open).toHaveBeenCalledExactlyOnceWith({
    kind: "page",
    profileId: "bpr_00000000-0000-4000-8000-000000000003",
    url: "https://www.linkedin.com/in/someone",
  });
  await tabOpened();
  expect(navigation.routes[0]!.params).toMatchObject({ threadId });
  expect(linking.openURL).not.toHaveBeenCalled();
});

it("opens a link tapped in an app's own tab in this phone's browser, with no conversation", async () => {
  const { host, openWindow } = app("tab");
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  openWindow("https://www.reddit.com/r/opensteer");
  expect(open).toHaveBeenCalledExactlyOnceWith({
    kind: "page",
    profileId: "bpr_00000000-0000-4000-8000-000000000003",
    url: "https://www.reddit.com/r/opensteer",
  });
  await tabOpened();
  expect(navigation.routes[0]!.params).not.toHaveProperty("threadId");
  expect(linking.openURL).not.toHaveBeenCalled();
});

it("sends a navigation of the app's frame to the system, which proves no tap, even in a conversation", () => {
  const { host, follow } = app("conversation");
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  // Android reports no kind of navigation; iOS reports a script's synthetic click as a click.
  follow("https://www.reddit.com/r/opensteer");
  expect(open).not.toHaveBeenCalled();
  expect(linking.openURL).toHaveBeenCalledExactlyOnceWith("https://www.reddit.com/r/opensteer");
});

it("leaves the app's own pages in place, never opens another scheme, and uses the system without a place", () => {
  const { host, openWindow } = app("nothing");
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  openWindow("javascript:alert(1)");
  openWindow("tel:+15555550100");
  expect(linking.openURL).not.toHaveBeenCalled();
  openWindow("https://www.linkedin.com/in/someone");
  expect(linking.openURL).toHaveBeenCalledExactlyOnceWith("https://www.linkedin.com/in/someone");
  expect(open).not.toHaveBeenCalled();
  const view = webViews.at(-1)!;
  expect(
    view.onShouldStartLoadWithRequest!({
      url: "https://host.test/v1/plugin-pages/app_1/dark/token/settings",
      isTopFrame: true,
      navigationType: "click",
    } as Parameters<NonNullable<WebViewProps["onShouldStartLoadWithRequest"]>>[0]),
  ).toBe(true);
});

it("lets what stands over the screen give way before a link's tab opens under it", async () => {
  const closeSheet = vi.fn();
  const { host, openWindow } = app("tab", closeSheet);
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  openWindow("https://www.linkedin.com/in/someone");
  expect(closeSheet).toHaveBeenCalledOnce();
  expect(closeSheet.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0]!);
  await tabOpened();
});

it("gates mobile UI actions on native focus and one action per native touch", () => {
  const onUiAction = vi.fn();
  const host = new MockHostClient({ latencyMs: 0 });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const payload = JSON.stringify({
    action: "navigate",
    target: { taskId: "thr_00000000-0000-4000-8000-000000000001" },
  });

  act(() =>
    root.render(
      <AppFrame pluginId="app_1" client={host} onUiAction={onUiAction} uiActionsEnabled />,
    ),
  );
  const view = webViews.at(-1)!;
  const post = () =>
    act(() =>
      view.onMessage!({ nativeEvent: { data: payload } } as Parameters<
        NonNullable<WebViewProps["onMessage"]>
      >[0]),
    );

  // Without a native touch, JS calling ReactNativeWebView.postMessage directly is ignored.
  post();
  expect(onUiAction).not.toHaveBeenCalled();

  // After one native touch, exactly one action is accepted; a second looped call is ignored.
  const wrapper = container.querySelector("[data-touch-wrapper='true']") as HTMLElement;
  act(() => {
    wrapper.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  post();
  post();
  expect(onUiAction).toHaveBeenCalledTimes(1);

  // While unfocused (uiActionsEnabled=false), even a touched frame ignores UI actions.
  act(() =>
    root.render(
      <AppFrame pluginId="app_1" client={host} onUiAction={onUiAction} uiActionsEnabled={false} />,
    ),
  );
  act(() => {
    wrapper.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  });
  post();
  expect(onUiAction).toHaveBeenCalledTimes(1);
});

it("says a page can't open on a Home with no separate address for pages, with no retry", () => {
  const shown = appView.shown;
  appView.shown = { view: null, failed: true, reason: "app-address-unavailable" };
  try {
    app("nothing");
    expect(document.body.textContent).toContain(
      "Pages can’t open in this Opensteer: it has no separate address for them.",
    );
    expect(document.body.textContent).not.toContain("Tap to retry");
  } finally {
    appView.shown = shown;
  }
});

it("explains turned-off and pageless plugin refusals without offering a pointless retry", () => {
  const shown = appView.shown;
  try {
    appView.shown = { view: null, failed: true, reason: "plugin-off" };
    app("nothing");
    expect(document.body.textContent).toContain("Set this plugin to Allow to open its page.");
    expect(document.body.textContent).not.toContain("Tap to retry");

    document.body.replaceChildren();
    appView.shown = { view: null, failed: true, reason: "plugin-no-page" };
    app("nothing");
    expect(document.body.textContent).toContain("This plugin has no page now.");
    expect(document.body.textContent).not.toContain("Tap to retry");
  } finally {
    appView.shown = shown;
  }
});

it("gives a mock Home's page to the web view as its HTML, never as a data address", () => {
  const shown = appView.shown;
  const page = "<!doctype html><title>Thread</title><p>Offsite venues</p>";
  appView.shown = {
    view: { title: "Thread", url: `data:text/html,${encodeURIComponent(page)}` },
    failed: false,
    reason: null,
  };
  try {
    app("nothing");
    expect(webViews.at(-1)?.source).toEqual({ html: page });
  } finally {
    appView.shown = shown;
  }
});

it("never hands the web view an address without a host from a real Home: the page failed", () => {
  const shown = appView.shown;
  try {
    for (const url of [
      "data:text/html,<p>page</p>",
      "file:///etc/hosts",
      "about:blank",
      "blob:https://key.apps.example.test/0f8e",
      "not a url",
    ]) {
      webViews.length = 0;
      appView.shown = { view: { title: "Page", url }, failed: false, reason: null };
      app("nothing", undefined, "real");
      expect(webViews).toEqual([]);
      expect(document.body.textContent).toContain("Could not load this app. Tap to retry.");
      document.body.replaceChildren();
    }
  } finally {
    appView.shown = shown;
  }
  expect(frameSource("https://key.apps.example.test:8443/x?row=1", false)).toEqual({
    uri: "https://key.apps.example.test:8443/x?row=1",
  });
  // Forms a URL parser repairs into a host, which the web view does not read as one.
  for (const repaired of ["http:example.com/p", "http:/example.com/p", "https:///example.com/p"])
    expect(frameSource(repaired, false)).toBeNull();
  // A mock's base64 page isn't read: the mock never makes one.
  expect(frameSource("data:text/html;base64,PHA+", true)).toBeNull();
});

it("shows a conversation's localhost link only in its private preview and closes it with the view", async () => {
  const { host, openWindow, threadId } = app("conversation");
  const id = "app_11111111-1111-1111-1111-111111111111";
  const entryUrl = "https://ceirceirceirceirceirceirce.pages.example.test/dev";
  const preview = vi.fn().mockResolvedValue({ ok: true, data: { id, entryUrl } });
  Object.assign(host.rpc, { "task.preview": preview });
  offersPreviews(host);
  const open = vi.spyOn(host as unknown as TabsClient, "openTab");
  await act(async () => {
    openWindow("http://localhost:5173/dev");
  });
  expect(preview).toHaveBeenCalledWith({ threadId, port: 5173, path: "/dev", theme: "dark" });
  expect(webViews.at(-1)!.source).toEqual({ uri: entryUrl });
  const view = webViews.at(-1)!;
  for (const navigationType of [undefined, "click"]) {
    expect(
      view.onShouldStartLoadWithRequest!({
        url: "https://outside.example.test/",
        isTopFrame: true,
        navigationType,
      } as Parameters<NonNullable<WebViewProps["onShouldStartLoadWithRequest"]>>[0]),
    ).toBe(false);
  }
  expect(open).not.toHaveBeenCalled();
  expect(linking.openURL).not.toHaveBeenCalled();
  act(() => roots.pop()!.unmount());
  expect(preview).toHaveBeenLastCalledWith({ close: id });
});

it("shows how to start a stopped server before mounting a WebView and opens it when ready", async () => {
  const { host, openWindow } = app("conversation");
  const id = "app_11111111-1111-1111-1111-111111111111";
  const entryUrl = "https://ceirceirceirceirceirceirce.pages.example.test/dev";
  const preview = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, data: { waiting: true } })
    .mockResolvedValue({ ok: true, data: { id, entryUrl } });
  Object.assign(host.rpc, { "task.preview": preview });
  offersPreviews(host);
  vi.useFakeTimers();
  try {
    await act(async () => {
      openWindow("http://localhost:5173/dev");
    });
    expect(document.body.textContent).toContain("Nothing is running here yet");
    expect(document.body.textContent).toContain(
      "Ask your agent to start the dev server. The page opens here by itself.",
    );
    expect(webViews.some((v) => (v.source as { uri?: string })?.uri === entryUrl)).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(webViews.at(-1)!.source).toEqual({ uri: entryUrl });
    expect(document.body.textContent).not.toContain("Nothing is running here yet");
    act(() => roots.pop()!.unmount());
    await vi.advanceTimersByTimeAsync(6000);
    expect(preview).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
