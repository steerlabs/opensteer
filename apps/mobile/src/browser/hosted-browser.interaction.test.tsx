// @vitest-environment happy-dom
import { act, useImperativeHandle, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  HostedBrowser,
  hostedBrowserHome,
  workspaceBrowsers,
  tabSuccessor,
  type HostedBrowserHome,
} from "@opensteer/client/host";
import { frontTabCases } from "@opensteer/client/test-support";
import { MockHostClient } from "@opensteer/client/mock";
import { createId, TabSchema, TabIdSchema } from "@opensteer/core";
import type { WebViewMessageEvent, WebViewProps } from "react-native-webview";
import { NativeFrame, HostedMobilePage, HostedLaunch } from "./hosted-browser.js";

const native = vi.hoisted(() => ({
  injectJavaScript: vi.fn(),
  props: null as WebViewProps | null,
  foreground: true,
  share: vi.fn(async (_uri: string) => {}),
  write: vi.fn(),
  remove: vi.fn(),
  drawn: true,
  activate: vi.fn(async (_tag: string) => {}),
  deactivate: vi.fn(async (_tag: string) => {}),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "unique" }));
vi.mock("expo-sharing", () => ({ shareAsync: native.share }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  Directory: class {
    uri: string;
    constructor(...parts: string[]) {
      this.uri = parts.join("/");
    }
    create() {}
    delete = native.remove;
  },
  File: class {
    uri: string;
    size = 0;
    constructor(dir: { uri: string }, name: string) {
      this.uri = dir.uri + "/" + name;
    }
    create() {}
    writeSync(data: string, options: unknown) {
      native.write(data, options);
      this.size += Buffer.byteLength(data, "base64");
    }
  },
}));
vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: native.activate,
  deactivateKeepAwake: native.deactivate,
}));
vi.mock("react-native", () => ({
  View: "div",
  Button: ({ title, onPress }: { title: string; onPress: () => void }) => (
    <button onClick={onPress}>{title}</button>
  ),
  TextInput: "input",
  Modal: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Image: "img",
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({}) }));
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => native.foreground }));
vi.mock("../ui/page-presence.js", () => ({ useScreenDrawn: () => native.drawn }));
vi.mock("../ui/primitives.js", () => ({ AppText: "span" }));
vi.mock("../theme.js", () => ({ color: {}, space: {} }));
vi.mock("./floating-page.js", () => ({ usePageChrome: () => null }));
vi.mock("./toolbar.js", () => ({
  ToolbarMenu: ({
    title,
    sections,
  }: {
    title: string;
    sections: { label: string; onPress: () => void }[][];
  }) => (
    <div>
      {title}
      {sections.flat().map((row) => (
        <button key={row.label} onClick={row.onPress}>
          {row.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("./browser-page.js", () => ({
  BrowserPage: ({ nativeContent }: { nativeContent: React.ReactNode }) => nativeContent,
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: WebViewProps & { ref: Ref<{ injectJavaScript: (value: string) => void }> }) => {
    native.props = props;
    useImperativeHandle(props.ref, () => ({ injectJavaScript: native.injectJavaScript }), []);
    return null;
  },
}));

it("uses the top-level native carrier once, checks the sender and hides a backgrounded page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const open = vi.fn(async () => ({ url: "https://frame.example/source/slot-3/?door=once" }));
  const browser = new HostedBrowser(
    client,
    {
      browserId: "cloud",
      profileId: createId("browserProfile"),
      computerId: createId("runner"),
    },
    { open, hint: vi.fn() },
  );
  const draw = () =>
    act(async () => {
      root.render(<NativeFrame browser={browser} tabId={browser.id("one")} focused shown />);
    });
  try {
    await draw();
    const source = native.props?.source;
    expect(source).toEqual({
      uri: "https://frame.example/source/slot-3/browser.html?door=once&tab=one",
    });
    const message = (url: string, payload: unknown) =>
      act(() => {
        native.props?.onMessage?.({
          nativeEvent: { url, data: JSON.stringify(payload) },
        } as WebViewMessageEvent);
      });
    const ready = { os: "browser", t: "ready", speaks: [1] };
    const current = "https://frame.example/s/test/source/slot-3/browser.html";
    message("https://other.example/", ready);
    expect(native.injectJavaScript).not.toHaveBeenCalled();
    message(current, ready);
    expect(native.injectJavaScript).toHaveBeenCalledWith(
      expect.stringContaining(
        '__opensteerBrowser?.receive({"os":"browser","t":"connect","v":1,"caps":{"presence":false,"screenAwake":true,"downloadChunks":true}',
      ),
    );
    message(current, {
      t: "connected",
      v: 1,
      caps: { screenAwake: true, files: true, downloadChunks: true },
    });
    message(current, {
      t: "tabs",
      active: "one",
      tabs: [
        {
          id: "one",
          title: "Page",
          icon: "",
          url: "https://example.org/",
          canGoBack: false,
          canGoForward: false,
          openerId: null,
          popup: false,
          crashed: false,
          unresponsive: false,
        },
      ],
    });
    const first = browser.getSnapshot().tabs[0]!;
    const tabs = [first, { ...first, id: "other" }];
    message(current, { t: "tabs", active: "other", tabs });
    expect(native.props?.pointerEvents).toBe("none");
    message(current, { t: "tabs", active: "one", tabs });
    expect(native.props?.pointerEvents).not.toBe("none");
    const piece = {
      t: "download-chunk",
      tabId: "one",
      id: "id1",
      name: "guide.pdf",
      size: 6,
      i: 0,
      data: "Ym9vaw==",
      last: false,
      receipt: true,
    };
    message("https://other.example/", piece);
    message(current, { ...piece, tabId: "other" });
    expect(native.write).not.toHaveBeenCalled();
    const tooLarge = {
      t: "download",
      tabId: "one",
      id: "big",
      name: "export.zip",
      state: "done",
      received: 536870913,
      total: 536870913,
    };
    message(current, tooLarge);
    expect(container.textContent).toContain(
      "This file is too large for this phone. It stays in the cloud browser.",
    );
    expect(native.write).not.toHaveBeenCalled();
    act(() => container.querySelector("button")!.click());
    message(current, tooLarge);
    expect(container.textContent).not.toContain("too large");
    message(current, piece);
    expect(native.write).toHaveBeenCalledWith("Ym9vaw==", { encoding: "base64", append: true });
    expect(native.injectJavaScript).toHaveBeenLastCalledWith(
      expect.stringContaining('"t":"download-receipt","tabId":"one","id":"id1","i":0'),
    );
    expect(container.textContent).not.toContain("Share");
    expect(JSON.stringify(browser.getSnapshot())).not.toContain(piece.data);
    message(current, { ...piece, i: 1, data: "ISE=", last: true });
    expect(container.textContent).toContain("guide.pdf");
    expect(native.share).not.toHaveBeenCalled();
    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((b) => b.textContent === "Share")!
        .click();
    });
    expect(native.share).toHaveBeenCalledWith("file:///cache/hosted-downloads/unique/guide.pdf");
    expect(native.remove).toHaveBeenCalledOnce();
    message(current, {
      t: "download",
      tabId: "one",
      id: "id2",
      name: piece.name,
      state: "coming",
      received: 1,
      total: 6,
    });
    expect(container.textContent).toContain("Downloading");
    message(current, { ...piece, id: "id2" });
    const started = { t: "video-playing", tabId: "one", on: true };
    const pending = Promise.withResolvers<void>();
    native.activate.mockReturnValueOnce(pending.promise);
    message("https://other.example/", started);
    expect(native.activate).not.toHaveBeenCalled();
    message(current, started);
    expect(native.activate).toHaveBeenCalledOnce();
    const tag = native.activate.mock.calls[0]![0];
    expect(tag).not.toBe("opensteer-voice");
    native.foreground = false;
    await draw();
    expect(native.props?.source).toBe(source);
    expect(open).toHaveBeenCalledOnce();
    expect(native.injectJavaScript).toHaveBeenLastCalledWith(
      expect.stringContaining('"t":"visibility","visible":false,"focused":false'),
    );
    message(current, started);
    expect(native.activate).toHaveBeenCalledOnce();
    native.foreground = true;
    await draw();
    message(current, started);
    expect(native.remove).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Resuming download");
    expect(container.textContent).not.toContain("Downloading");
    message(current, { ...piece, id: "id2", i: 1, data: "ISE=", last: true });
    expect(container.textContent).not.toContain("Share");
    const next = native.activate.mock.calls[1]![0];
    expect(next).not.toBe(tag);
    pending.resolve();
    await act(async () => {});
    expect(native.deactivate).toHaveBeenCalledExactlyOnceWith(tag);
    // A WebView can also be retired by the OS while the app is hidden.
    await act(async () => browser.frame.retry());
    message(current, ready);
    message(current, { t: "connected", v: 1, caps: { files: true, downloadChunks: true } });
    message(current, { t: "tabs", active: "one", tabs });
    expect(container.textContent).toContain("Resuming download");
    expect(browser.getSnapshot().download).toBeUndefined();
    message(current, { ...piece, id: "id2" });
    expect(container.textContent).not.toContain("Resuming download");
    message(current, { ...piece, id: "id2", i: 1, last: true, data: "ISE=" });
    expect(container.textContent).toContain("guide.pdf");
    expect(container.textContent).toContain("Share");
    expect(native.write).toHaveBeenCalledTimes(5);
    await act(async () => browser.signOut());
    expect(native.deactivate).toHaveBeenLastCalledWith(next);
    expect(native.injectJavaScript).toHaveBeenLastCalledWith(
      expect.stringContaining('"t":"sign-out"'),
    );
  } finally {
    act(() => root.unmount());
    client.dispose();
    vi.unstubAllGlobals();
  }
});

it("keeps the top-level Watch transparent while asleep and connects the same WebView on wake", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.foreground = true;
  native.injectJavaScript.mockClear();
  const root = createRoot(document.createElement("div"));
  const client = new MockHostClient({ latencyMs: 0 });
  const open = vi.fn(async () => ({ url: "https://frame.example/source/slot-3/?door=once" }));
  const person = new HostedBrowser(
    client,
    { browserId: "cloud", profileId: createId("browserProfile"), computerId: createId("runner") },
    { open, hint: vi.fn() },
  );
  const tabId = person.id("one");
  const watch = person.watch(tabId);
  const send = (url: string, t: string) =>
    act(() =>
      native.props?.onMessage?.({
        nativeEvent: { url, data: JSON.stringify({ os: "browser", t, speaks: [1] }) },
      } as WebViewMessageEvent),
    );
  try {
    await act(async () =>
      root.render(<NativeFrame browser={watch} tabId={tabId} focused={false} shown />),
    );
    const before = native.props?.source;
    send("https://other.example/", "asleep");
    expect(watch.getSnapshot().phase).toBe("connecting");
    const shell = "https://frame.example/s/test/source/slot-3/browser.html";
    send(shell, "asleep");
    expect(watch.getSnapshot().phase).toBe("sleeping");
    expect(native.props?.style).toMatchObject({ backgroundColor: "transparent" });
    expect(native.injectJavaScript).not.toHaveBeenCalled();
    send(shell, "ready");
    expect(native.props?.source).toBe(before);
    expect(native.injectJavaScript).toHaveBeenCalledExactlyOnceWith(
      expect.not.stringContaining("screenAwake"),
    );
    expect(native.injectJavaScript).not.toHaveBeenCalledWith(expect.stringContaining("frontTab"));
    expect(native.injectJavaScript).not.toHaveBeenCalledWith(
      expect.stringContaining("downloadChunks"),
    );
    expect(open).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    client.dispose();
    vi.unstubAllGlobals();
  }
});

it("distinguishes an update from an unavailable browser before mounting the native frame", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.foreground = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const open = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      error: {
        code: "runner_offline",
        reason: "incompatible-browser-reply",
        message: "private detail",
      },
    })
    .mockResolvedValueOnce({
      ok: false,
      error: { code: "runner_offline", message: "Check for updates and try again." },
    })
    .mockResolvedValue({ ok: true, data: { url: "https://frame.example/run/" } });
  Object.assign(client.rpc, { "browser.hosted.open": open });
  const browser = new HostedBrowser(
    client,
    { browserId: "cloud", profileId: createId("browserProfile"), computerId: createId("runner") },
    hostedBrowserHome(client),
  );
  try {
    await act(async () => root.render(<NativeFrame browser={browser} focused shown />));
    expect(container.textContent).toContain("Check for updates and try again.");
    expect(container.textContent).not.toContain("private detail");
    const retry = () => container.querySelector("button")!;
    expect(retry().textContent).toBe("Try again");
    expect(open).toHaveBeenCalledOnce();
    await act(async () => retry().click());
    expect(container.textContent).toContain("Can’t reach your browser.");
    expect(container.textContent).not.toContain("Check for updates");
    expect(open).toHaveBeenCalledTimes(2);
    await act(async () => retry().click());
    expect(open).toHaveBeenCalledTimes(3);
    expect(browser.getSnapshot().phase).toBe("connecting");
  } finally {
    act(() => root.unmount());
    client.dispose();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["full", "No room for your browser right now. It opens by itself as soon as there is."],
  ["growing", "Getting more room for your browser. This takes about a minute."],
  ["opening", "Opening your browser…"],
  ["another wait", "Opening your browser…"],
])("shows the %s wait with nothing to press", async (waiting, words) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.foreground = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const place = { profileId: createId("browserProfile"), computerId: createId("runner") };
  const browser = new HostedBrowser(
    client,
    { browserId: "cloud", ...place },
    { open: vi.fn(async () => ({ waiting })), hint: vi.fn() },
  );
  try {
    await act(async () => root.render(<NativeFrame browser={browser} focused shown />));
    expect(container.textContent).toBe(words);
  } finally {
    act(() => root.unmount());
    client.dispose();
    vi.unstubAllGlobals();
  }
});

it("says that a browser is not there, rather than that it cannot be reached", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.foreground = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const place = { profileId: createId("browserProfile"), computerId: createId("runner") };
  const open = vi.fn(async () => {
    throw new Error("Cloud browser unavailable.");
  });
  const browser = new HostedBrowser(
    client,
    { browserId: "x-work", ...place },
    { open, hint: vi.fn() },
  );
  const words = "This cloud browser isn’t available right now.";
  const render = (missing: string | null) =>
    act(async () => root.render(<NativeFrame browser={browser} focused shown missing={missing} />));
  try {
    await render(words);
    expect(container.textContent).toBe(words + "Try again");
    await render(null);
    expect(container.textContent).toBe("Can’t reach your browser.Try again");
    // While it is asked for again, nothing is said against it.
    open.mockReturnValue(new Promise<never>(() => {}));
    await render(words);
    await act(async () => container.querySelector("button")!.click());
    expect(container.textContent).toBe("Opening your browser…");
  } finally {
    act(() => root.unmount());
    client.dispose();
    vi.unstubAllGlobals();
  }
});

it("discards a failed native load and ignores late messages until a manual retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  native.foreground = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const origin = "https://frame.example";
  const open = vi
    .fn(async () => ({ url: origin + "/run/?ticket=fresh" }))
    .mockResolvedValueOnce({ url: origin + "/run/?ticket=once" });
  const browser = new HostedBrowser(
    client,
    { browserId: "cloud", profileId: createId("browserProfile"), computerId: createId("runner") },
    { open, hint: vi.fn() },
  );
  try {
    await act(async () => root.render(<NativeFrame browser={browser} focused shown />));
    const old = native.props!;
    const fail = (url: string) =>
      act(() => {
        old.onMessage?.({
          nativeEvent: { url, data: JSON.stringify({ os: "browser", t: "start_failed" }) },
        } as WebViewMessageEvent);
      });
    fail("https://other.example/");
    expect(browser.getSnapshot().phase).toBe("connecting");
    fail(origin + "/run/browser.html");
    expect(container.textContent).toContain("Your browser couldn't start.");
    expect(open).toHaveBeenCalledOnce();
    const retry = container.querySelector("button")!;
    expect(retry.textContent).toBe("Try again");
    await act(async () => retry.click());
    expect(open).toHaveBeenCalledTimes(2);
    expect(native.props?.source).toEqual({ uri: origin + "/run/browser.html?ticket=fresh" });
    fail(origin + "/run/browser.html");
    expect(browser.getSnapshot().phase).toBe("connecting");
  } finally {
    act(() => root.unmount());
    client.dispose();
    vi.unstubAllGlobals();
  }
});

it("knows which profile is launching before the cloud returns a tab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const browser = new HostedBrowser(
    client,
    {
      browserId: "cloud",
      profileId: client.getSnapshot().browserProfiles[0]!.id,
      computerId: createId("runner"),
    },
    { open: async () => ({ signedOut: true }), hint: vi.fn() },
  );
  const manage = vi.fn();
  vi.spyOn(workspaceBrowsers(client), "launching").mockReturnValue(browser);
  try {
    await act(async () => root.render(<HostedLaunch client={client} onManage={manage} />));
    expect(container.textContent).toContain("Using Personal · Cloud Computer");
    const button = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Manage profiles…",
    );
    await act(async () => button!.click());
    expect(manage).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("offers a sleeping pin its saved page without opening a WebView over the wrong tab", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const open = vi.fn(async () => ({ url: "https://frame.example/source/slot-3/?door=once" }));
  const browser = new HostedBrowser(
    client,
    {
      browserId: "cloud",
      profileId: createId("browserProfile"),
      computerId: createId("runner"),
    },
    { open, hint: vi.fn() },
  );
  const tabId = browser.id("one");
  const stamp = new Date().toISOString();
  const tab = TabSchema.parse({
    tabId,
    title: "Saved",
    state: "open",
    kind: "page",
    profile: { profileId: browser.placement.profileId, name: "Browser" },
    computer: { computerId: browser.placement.computerId, name: "Computer" },
    createdAt: stamp,
    updatedAt: stamp,
    groupId: null,
    openedBy: "person",
    usedBy: [],
    url: "https://example.org/",
  });
  const tabs = client.getSnapshot().tabs;
  expect(
    tabs.replaceCurrent({
      layout: { revision: tabs.layout.revision + 1, items: [{ kind: "tab", tabId, pinned: true }] },
      complete: true,
      tabs: [tab],
    }),
  ).toBe(true);
  const show = vi.fn();
  const render = () =>
    act(async () =>
      root.render(
        <HostedMobilePage
          deploymentId="test"
          browser={browser}
          hostClient={client}
          tabId={tabId}
          connected
          presence={{ shown: true, held: true, interactive: true }}
          goTo={undefined}
          onSearch={() => undefined}
          onWent={() => undefined}
          onOpenTab={vi.fn()}
          onSwitchTab={show}
          onTyping={vi.fn()}
          onViewing={vi.fn()}
        />,
      ),
    );
  try {
    await render();
    expect(open).toHaveBeenCalledOnce();
    await act(async () => client.patchLocalTab(tabId, { state: "asleep" }));
    expect(container.textContent).toContain("This page has closed.");
    expect(open).toHaveBeenCalledOnce();
    expect(show).not.toHaveBeenCalled();
    const replacement = browser.id("fresh");
    const restore = vi.spyOn(workspaceBrowsers(client), "reopenTab").mockResolvedValue({
      ...tab,
      tabId: replacement,
    });
    await act(async () => container.querySelector("button")!.click());
    expect(restore).toHaveBeenCalledExactlyOnceWith(tabId);
    expect(show).toHaveBeenCalledExactlyOnceWith(replacement);
  } finally {
    act(() => root.unmount());
    client.dispose();
    vi.unstubAllGlobals();
  }
});

// Also after a test that ran out of time, so that it takes no other one along.
afterEach(() => {
  native.drawn = native.foreground = true;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([60_000, 3_600_000])("keeps the cloud page through %i ms away from the app", async (ms) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  const client = new MockHostClient({ latencyMs: 0 });
  const open = vi.fn(async () => ({ url: "https://frame.example/run/" }));
  const browser = new HostedBrowser(
    client,
    { browserId: "cloud", profileId: createId("browserProfile"), computerId: createId("runner") },
    { open, hint: vi.fn() },
  );
  const { front, initial } = frontTabCases[0]!;
  const history = vi.spyOn(browser, "history").mockReturnValue(true);
  const draw = (shown: boolean) =>
    act(async () => {
      root.render(
        <HostedMobilePage
          deploymentId="test"
          browser={browser}
          hostClient={client}
          tabId={browser.id(front)}
          connected
          presence={{ shown, held: shown, interactive: shown && native.foreground }}
          goTo={undefined}
          onSearch={vi.fn()}
          onWent={vi.fn()}
          onOpenTab={vi.fn()}
          onSwitchTab={vi.fn()}
          onTyping={vi.fn()}
          onViewing={vi.fn()}
        />,
      );
    });
  const message = (data: unknown) =>
    act(() =>
      native.props!.onMessage!({
        nativeEvent: { url: "https://frame.example/run/", data: JSON.stringify(data) },
      } as WebViewMessageEvent),
    );
  try {
    await draw(true);
    message({ os: "browser", t: "ready", speaks: [1] });
    message({ t: "connected", v: 1, caps: { history: true } });
    message(initial);
    const source = native.props!.source;
    expect(history).toHaveBeenCalledWith(front);
    history.mockClear();
    native.foreground = false;
    await draw(true); // Interrupted but the screen is still drawn.
    message({
      ...initial,
      tabs: initial.tabs.map((tab) => ({ ...tab, url: "https://example.org/changed" })),
    });
    expect.soft(history).not.toHaveBeenCalled();
    await draw(false); // Background.
    expect.soft(browser.frame.mounted).toBe(true);
    expect(browser.frame.visible).toBe(false);
    await act(async () => {
      // A phone stops the app's timers while it is away: jump over the middle of a long trip.
      await vi.advanceTimersByTimeAsync(30_000);
      vi.setSystemTime(Date.now() + ms - 60_000);
      await vi.advanceTimersByTimeAsync(30_000);
    });
    native.foreground = true;
    await draw(true);
    expect(open).toHaveBeenCalledOnce();
    expect(native.props!.source).toBe(source);
    expect(browser.frame.visible).toBe(true);
    expect(history).toHaveBeenCalledExactlyOnceWith(front);
    native.drawn = false;
    await draw(false); // Another screen covers the route.
    expect(browser.frame.mounted).toBe(false);
  } finally {
    native.drawn = native.foreground = true;
    act(() => root.unmount());
    client.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(frontTabCases)(
  "follows the browser on the phone strip — $what",
  async ({ front, initial, messages, expected, selects }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    native.foreground = true;
    native.injectJavaScript.mockClear();
    const root = createRoot(document.createElement("div"));
    const client = new MockHostClient({ latencyMs: 0 });
    const open = vi.fn(async () => ({ url: "https://frame.example/source/slot-3/?door=once" }));
    const browser = new HostedBrowser(
      client,
      { browserId: "cloud", profileId: createId("browserProfile"), computerId: createId("runner") },
      {
        open,
        hint: async () => ({ layout: client.getSnapshot().tabs.layout, tabs: [], closeTabIds: [] }),
      },
    );
    let selected = browser.id(front);
    const show = (tabId: string) => {
      selected = TabIdSchema.parse(tabId);
      root.render(
        <HostedMobilePage
          deploymentId="test"
          browser={browser}
          hostClient={client}
          tabId={selected}
          connected
          presence={{ shown: true, held: true, interactive: true }}
          goTo={undefined}
          onSearch={() => undefined}
          onWent={() => undefined}
          onOpenTab={vi.fn()}
          onSwitchTab={show}
          onTyping={vi.fn()}
          onViewing={vi.fn()}
        />,
      );
    };
    const send = (data: unknown) =>
      native.props!.onMessage!({
        nativeEvent: { url: "https://frame.example/run/browser.html", data: JSON.stringify(data) },
      } as WebViewMessageEvent);
    try {
      await act(async () => show(selected));
      await act(async () => {
        send({ os: "browser", t: "ready", speaks: [1] });
        send({ t: "connected", v: 1, caps: { frontTab: true } });
        send(initial);
      });
      const before = client.getSnapshot().tabs.strip;
      await act(async () => {
        for (const message of messages) send(message);
        // The enclosing WorkspaceBrowser routes a closed row to its neighbour.
        const after = client.getSnapshot().tabs.strip;
        if (!after.ordered.includes(selected)) {
          const next = tabSuccessor(before, after, selected);
          if (next) show(next);
        }
      });
      expect(selected).toBe(browser.id(expected));
      const commands = native.injectJavaScript.mock.calls.map(([s]) =>
        JSON.parse(s.slice(s.indexOf("({") + 1, s.indexOf(");true;"))),
      );
      expect(commands.filter((m) => m.t === "select-tab").map((m) => m.tabId)).toEqual(selects);
      expect(commands[0]).toMatchObject({ t: "connect", caps: { frontTab: true } });
      expect(open).toHaveBeenCalledOnce();
    } finally {
      act(() => root.unmount());
      client.dispose();
      vi.unstubAllGlobals();
    }
  },
);

it("replaces a lost web process on the same tab, pauses on a repeat and waits for Try again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  native.foreground = true;
  const element = document.createElement("div");
  const root = createRoot(element);
  let ticket = 0;
  const open = vi.fn(async () => ({ url: `https://frame.example/run/?ticket=${++ticket}` }));
  const client = new MockHostClient({ latencyMs: 0 });
  const browser = new HostedBrowser(
    client,
    { browserId: "cloud", profileId: createId("browserProfile"), computerId: createId("runner") },
    { open, hint: vi.fn() },
  );
  const render = () =>
    act(async () => {
      root.render(<NativeFrame browser={browser} tabId={browser.id("one")} focused shown />);
    });
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  try {
    await render();
    const old = native.props!;
    await act(async () => old.onContentProcessDidTerminate?.(null!));
    expect(native.props!.source).toEqual({
      uri: "https://frame.example/run/browser.html?ticket=2&tab=one",
    });
    await act(async () => old.onContentProcessDidTerminate?.(null!));
    await act(async () => native.props!.onRenderProcessGone?.(null!));
    expect(open).toHaveBeenCalledTimes(2);
    expect(element.textContent).toContain("Opening");
    await tick(999);
    expect(open).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(open).toHaveBeenCalledTimes(3);
    await act(async () => native.props!.onContentProcessDidTerminate?.(null!));
    native.foreground = false;
    await render();
    native.foreground = true;
    await render();
    await tick(60000);
    expect(open).toHaveBeenCalledTimes(3);
    expect(element.textContent).toContain("keeps stopping");
    await act(async () => element.querySelector("button")!.click());
    expect(open).toHaveBeenCalledTimes(4);
    native.foreground = false;
    await render();
    await act(async () => native.props!.onContentProcessDidTerminate?.(null!));
    expect(open).toHaveBeenCalledTimes(4);
    native.foreground = true;
    await render();
    expect(open).toHaveBeenCalledTimes(5);
    // A document that stayed connected gets its own immediate replacement.
    for (const message of [
      { os: "browser", t: "ready", speaks: [1] },
      { t: "connected", v: 1, caps: {} },
    ]) {
      act(() =>
        native.props!.onMessage!({
          nativeEvent: { url: "https://frame.example/run/", data: JSON.stringify(message) },
        } as WebViewMessageEvent),
      );
    }
    await tick(15000);
    await act(async () => native.props!.onContentProcessDidTerminate?.(null!));
    expect(open).toHaveBeenCalledTimes(6);
    await act(async () => native.props!.onRenderProcessGone?.(null!));
    act(() => browser.signOut());
    await tick(1000);
    expect(open).toHaveBeenCalledTimes(6);
  } finally {
    native.foreground = true;
    act(() => root.unmount());
    client.dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(["partial", "finished"])(
  "reopens the same tab after native process loss with a %s download",
  async (stage) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    native.foreground = true;
    native.remove.mockClear();
    native.share.mockClear();
    const element = document.createElement("div");
    const root = createRoot(element);
    const client = new MockHostClient({ latencyMs: 0 });
    let ticket = 0;
    const url = "https://frame.example/run/";
    const open = vi.fn(async () => ({ url: url + "?ticket=" + ++ticket }));
    const browser = new HostedBrowser(
      client,
      { browserId: "cloud", profileId: createId("browserProfile"), computerId: createId("runner") },
      { open, hint: vi.fn() },
    );
    const send = (payload: unknown, view = native.props!) =>
      act(() =>
        view.onMessage?.({
          nativeEvent: { url, data: JSON.stringify(payload) },
        } as WebViewMessageEvent),
      );
    const connect = () => {
      send({ os: "browser", t: "ready", speaks: [1] });
      send({ t: "connected", v: 1, caps: { files: true, downloadChunks: true } });
      send({
        t: "tabs",
        active: "one",
        tabs: [
          {
            id: "one",
            title: "Page",
            icon: "",
            url,
            canGoBack: false,
            canGoForward: false,
            openerId: null,
            popup: false,
            crashed: false,
            unresponsive: false,
          },
        ],
      });
    };
    const first = {
      t: "download-chunk",
      tabId: "one",
      id: "export",
      name: "export.pdf",
      size: 6,
      i: 0,
      data: "Ym9vaw==",
      last: false,
    };
    const last = { ...first, i: 1, last: true, data: "ISE=", receipt: true };
    try {
      await act(async () =>
        root.render(<NativeFrame browser={browser} tabId={browser.id("one")} focused shown />),
      );
      connect();
      send(first);
      if (stage === "finished") send(last);
      const gone = native.props!;
      await act(async () => {
        if (stage === "partial") gone.onContentProcessDidTerminate!(null!);
        else gone.onRenderProcessGone!(null!);
      });
      expect(native.props!.source).toEqual({ uri: url + "browser.html?ticket=2&tab=one" });
      connect();
      send(last, gone);
      if (stage === "partial") {
        expect(native.remove).toHaveBeenCalledOnce();
        expect(element.textContent).toContain("Resuming download");
        expect(element.textContent).not.toContain("Share");
        send(first);
        send(last);
      } else expect(native.remove).not.toHaveBeenCalled();
      expect(element.textContent).toContain("export.pdf");
      await act(async () =>
        Array.from(element.querySelectorAll("button"))
          .find((b) => b.textContent === "Share")!
          .click(),
      );
      expect(native.share).toHaveBeenCalledOnce();
      expect(native.remove).toHaveBeenCalledTimes(stage === "partial" ? 2 : 1);
    } finally {
      act(() => root.unmount());
      client.dispose();
      vi.unstubAllGlobals();
    }
  },
);

it("keeps trying on phone after a refused WebView load, respects backgrounding and strict same-origin, and stops on a refusal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const random = vi.spyOn(Math, "random").mockReturnValue(1);
  native.foreground = true;
  const element = document.createElement("div");
  const root = createRoot(element);
  const client = new MockHostClient({ latencyMs: 0 });
  const origin = "https://frame.example";
  let ticket = 0;
  const open = vi.fn<HostedBrowserHome["open"]>(async () => ({
    url: `${origin}/source/slot-12/?ticket=${++ticket}`,
  }));
  const browser = new HostedBrowser(
    client,
    { browserId: "cloud", profileId: createId("browserProfile"), computerId: createId("runner") },
    { open, hint: vi.fn() },
  );
  const render = () =>
    act(async () => {
      root.render(<NativeFrame browser={browser} tabId={browser.id("one")} focused shown />);
    });
  try {
    await render();
    expect(open).toHaveBeenCalledOnce();

    // Another origin stays strictly refused on navigation, messages and errors.
    expect(
      native.props?.onShouldStartLoadWithRequest?.({
        url: "https://other.example/browser.html",
      } as never),
    ).toBe(false);
    await act(async () => {
      native.props?.onError?.({
        nativeEvent: { url: "https://other.example/browser.html" },
      } as never);
    });
    expect(open).toHaveBeenCalledOnce();

    // A refused load on the browser's own origin must NOT stop it for good.
    await act(async () => {
      native.props?.onError?.({
        nativeEvent: { url: `${origin}/source/slot-12/browser.html` },
      } as never);
    });
    expect(open).toHaveBeenCalledTimes(2);
    expect(browser.getSnapshot().phase).toBe("retrying");
    expect(element.textContent).toBe(
      "Can’t reach your browser right now. Opensteer keeps trying.Try again",
    );

    // Phone in pocket (background): zero asks until brought back to foreground.
    native.foreground = false;
    await render();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(open).toHaveBeenCalledTimes(2);

    // Back in foreground: asks at once and recovers when the host serves.
    native.foreground = true;
    await render();
    expect(open).toHaveBeenCalledTimes(3);
    await act(async () => {
      native.props?.onMessage?.({
        nativeEvent: {
          url: `${origin}/source/slot-12/browser.html`,
          data: JSON.stringify({ os: "browser", t: "ready", speaks: [1] }),
        },
      } as WebViewMessageEvent);
      native.props?.onMessage?.({
        nativeEvent: {
          url: `${origin}/source/slot-12/browser.html`,
          data: JSON.stringify({ t: "connected", v: 1, caps: {} }),
        },
      } as WebViewMessageEvent);
      native.props?.onMessage?.({
        nativeEvent: {
          url: `${origin}/source/slot-12/browser.html`,
          data: JSON.stringify({
            t: "tabs",
            active: "one",
            tabs: [
              {
                id: "one",
                title: "Page",
                icon: "",
                url: "https://example.org/",
                canGoBack: false,
                canGoForward: false,
                openerId: null,
                popup: false,
                crashed: false,
                unresponsive: false,
              },
            ],
          }),
        },
      } as WebViewMessageEvent);
    });
    expect(browser.getSnapshot().phase).toBe("live");

    // A definite refusal in the middle switches off trying-again copy and stops.
    await act(async () => {
      native.props?.onError?.({
        nativeEvent: { url: `${origin}/source/slot-12/browser.html` },
      } as never);
    });
    expect(browser.getSnapshot().phase).toBe("retrying");
    open.mockResolvedValueOnce({ closed: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(browser.getSnapshot().phase).toBe("closed");
    expect(element.textContent).toBe("This browser has closed.");
    expect(element.textContent).not.toContain("Opensteer keeps trying.");
    const countAfterClosed = open.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(open).toHaveBeenCalledTimes(countAfterClosed);
  } finally {
    native.foreground = true;
    act(() => root.unmount());
    client.dispose();
    random.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
