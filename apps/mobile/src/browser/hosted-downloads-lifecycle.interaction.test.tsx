// @vitest-environment happy-dom
import { act, useImperativeHandle, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { HostedBrowser, type HostedBrowserHome } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { createId, TabSchema } from "@opensteer/core";
import type { WebViewMessageEvent, WebViewProps } from "react-native-webview";
import { HostedMobilePage, NativeFrame } from "./hosted-browser.js";
import { clearHostedDownloadCache, hostedDownloadsFor } from "./hosted-downloads.js";

const native = vi.hoisted(() => ({
  injectJavaScript: vi.fn(),
  props: null as WebViewProps | null,
  foreground: true,
  drawn: true,
  share: vi.fn(async (_uri: string) => {}),
  remove: vi.fn(),
  directories: new Set<string>(),
  seq: 0,
}));

vi.mock("expo-crypto", () => ({ randomUUID: () => `item-${++native.seq}` }));
vi.mock("expo-sharing", () => ({ shareAsync: native.share }));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  Directory: class Directory {
    uri: string;
    constructor(...parts: string[]) {
      this.uri = parts.join("/");
    }
    get name() {
      return this.uri.split("/").at(-1)!;
    }
    get exists() {
      return native.directories.has(this.uri);
    }
    create(options?: { intermediates?: boolean }) {
      if (options?.intermediates)
        native.directories.add(this.uri.slice(0, this.uri.lastIndexOf("/")));
      native.directories.add(this.uri);
    }
    delete() {
      native.remove(this.uri);
      for (const path of Array.from(native.directories))
        if (path === this.uri || path.startsWith(this.uri + "/")) native.directories.delete(path);
    }
    list() {
      return Array.from(native.directories)
        .filter((path) => path.startsWith(this.uri + "/"))
        .map((path) => new Directory(path));
    }
  },
  File: class {
    uri: string;
    size = 0;
    constructor(dir: { uri: string }, name: string) {
      this.uri = dir.uri + "/" + name;
    }
    create() {}
    writeSync(data: string) {
      this.size += Buffer.byteLength(data, "base64");
    }
  },
}));
vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: vi.fn(async () => {}),
  deactivateKeepAwake: vi.fn(async () => {}),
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
vi.mock("./toolbar.js", () => ({ ToolbarMenu: () => null }));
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

const frameUrl = "https://frame.example/run/browser.html";

function makeBrowser(
  client: MockHostClient,
  browserId = "cloud",
  open?: HostedBrowserHome["open"],
) {
  return new HostedBrowser(
    client,
    { browserId, profileId: createId("browserProfile"), computerId: createId("runner") },
    {
      open: open ?? (async () => ({ url: "https://frame.example/run/" })),
      hint: vi.fn(),
    },
  );
}

function send(payload: unknown, view = native.props) {
  act(() => {
    view?.onMessage?.({
      nativeEvent: { url: frameUrl, data: JSON.stringify(payload) },
    } as WebViewMessageEvent);
  });
}

function tabList(active: string, ids: readonly string[] = ["one", "two"]) {
  return {
    t: "tabs",
    active,
    tabs: ids.map((id) => ({
      id,
      title: `Tab ${id}`,
      icon: "",
      url: "https://example.org/",
      canGoBack: false,
      canGoForward: false,
      openerId: null,
      popup: false,
      crashed: false,
      unresponsive: false,
    })),
  };
}

function connect(active: string, ids: readonly string[] = ["one", "two"], view = native.props) {
  send({ os: "browser", t: "ready", speaks: [1] }, view);
  send({ t: "connected", v: 1, caps: { files: true, downloadChunks: true } }, view);
  send(tabList(active, ids), view);
}

function button(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll("button")).find(
    (item) => item.textContent === label,
  );
}

function sendFile(id: string, name: string, tabId = "one", complete = true, view = native.props) {
  const first = {
    t: "download-chunk",
    tabId,
    id,
    i: 0,
    name,
    size: 6,
    last: false,
    data: "Ym9vaw==",
  };
  send(first, view);
  if (complete) send({ ...first, i: 1, last: true, data: "ISE=", receipt: true }, view);
}

function fileDirs() {
  return Array.from(native.directories).filter((path) =>
    path.startsWith("file:///cache/hosted-downloads/"),
  );
}

afterEach(() => {
  clearHostedDownloadCache();
  native.foreground = native.drawn = true;
  native.props = null;
  native.directories.clear();
  native.seq = 0;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a finished download across tab switches and page unmount, and drops unfinished transfers on leave", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const browser = makeBrowser(client);
  const draw = (tab: string) =>
    act(async () => {
      root.render(<NativeFrame browser={browser} tabId={browser.id(tab)} focused shown />);
    });
  try {
    await draw("one");
    connect("one");
    sendFile("done-1", "report.pdf", "one", true);
    expect(container.textContent).toContain("report.pdf");
    expect(button(container, "Share")).toBeDefined();
    expect(fileDirs()).toHaveLength(1);

    // Switch to another tab and come back on the same open frame.
    await draw("two");
    send(tabList("two"));
    expect(native.remove).not.toHaveBeenCalled();
    expect(fileDirs()).toHaveLength(1);
    await draw("one");
    send(tabList("one"));
    expect(container.textContent).toContain("report.pdf");
    expect(button(container, "Share")).toBeDefined();

    // Unmount the page completely and mount it again.
    act(() => root.render(null));
    expect(native.remove).not.toHaveBeenCalled();
    expect(fileDirs()).toHaveLength(1);
    await draw("one");
    connect("one");
    expect(container.textContent).toContain("report.pdf");
    expect(button(container, "Share")).toBeDefined();

    // Start an unfinished download and leave the page: only the partial folder is removed.
    sendFile("partial-1", "partial.zip", "one", false);
    expect(fileDirs()).toHaveLength(2);
    act(() => root.render(null));
    expect(native.remove).toHaveBeenCalledOnce();
    expect(fileDirs()).toHaveLength(1);

    // Return and share the finished file: after sharing, both list and folder are gone.
    await draw("one");
    connect("one");
    expect(container.textContent).toContain("report.pdf");
    await act(async () => button(container, "Share")!.click());
    expect(native.share).toHaveBeenCalledWith("file:///cache/hosted-downloads/item-1/report.pdf");
    expect(button(container, "Share")).toBeUndefined();
    expect(fileDirs()).toHaveLength(0);
  } finally {
    act(() => root.unmount());
    client.dispose();
  }
});

it("lets a visible page finish downloading while a hidden page underneath changes state and unmounts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const browser = makeBrowser(client);
  const renderStack = (keepHidden: boolean) =>
    act(async () => {
      root.render(
        <>
          {keepHidden ? (
            <NativeFrame
              key="hidden"
              browser={browser}
              tabId={browser.id("one")}
              focused={false}
              shown={false}
            />
          ) : null}
          <NativeFrame key="visible" browser={browser} tabId={browser.id("two")} focused shown />
        </>,
      );
    });
  try {
    await renderStack(true);
    connect("two");
    const piece0 = {
      t: "download-chunk",
      tabId: "two",
      id: "visible-1",
      i: 0,
      name: "visible.pdf",
      size: 6,
      last: false,
      data: "Ym9vaw==",
    };
    send(piece0);
    expect(fileDirs()).toHaveLength(1);

    // Hidden page A sees a state change on its own tab (triggering its hidden interrupt effect).
    send({
      t: "download",
      tabId: "one",
      id: "hidden-1",
      name: "hidden.pdf",
      state: "coming",
      received: 1,
      total: 6,
    });
    expect(native.remove).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Resuming download");

    // Hidden page A unmounts (triggering its cleanup for tab "one").
    await renderStack(false);
    expect(native.remove).not.toHaveBeenCalled();
    expect(fileDirs()).toHaveLength(1);

    // Visible page B receives its last piece and finishes cleanly.
    send({ ...piece0, i: 1, last: true, data: "ISE=", receipt: true });
    expect(container.textContent).toContain("visible.pdf");
    expect(button(container, "Share")).toBeDefined();
    await act(async () => button(container, "Share")!.click());
    expect(native.share).toHaveBeenCalledWith("file:///cache/hosted-downloads/item-1/visible.pdf");
    expect(fileDirs()).toHaveLength(0);
  } finally {
    act(() => root.unmount());
    client.dispose();
  }
});

it("clears finished downloads from list and disk on sign-out while no page is open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const firstClient = new MockHostClient({ latencyMs: 0 });
  const firstBrowser = makeBrowser(firstClient);
  const nextClient = new MockHostClient({ latencyMs: 0 });
  const nextBrowser = makeBrowser(nextClient);
  const thirdClient = new MockHostClient({ latencyMs: 0 });
  const thirdBrowser = makeBrowser(thirdClient);
  try {
    await act(async () => {
      root.render(
        <NativeFrame browser={firstBrowser} tabId={firstBrowser.id("one")} focused shown />,
      );
    });
    connect("one");
    sendFile("done-1", "statement.pdf", "one", true);
    const firstStore = hostedDownloadsFor(firstBrowser);
    expect(firstStore.ready?.name).toBe("statement.pdf");
    expect(fileDirs()).toHaveLength(1);

    // Close the page before signing out.
    act(() => root.render(null));
    expect(fileDirs()).toHaveLength(1);

    // Browser sign-out clears both list and disk while unmounted.
    act(() => firstBrowser.signOut());
    expect(firstStore.ready).toBeNull();
    expect(fileDirs()).toHaveLength(0);

    // A later sign-in is not offered the earlier file.
    await act(async () => {
      root.render(
        <NativeFrame browser={nextBrowser} tabId={nextBrowser.id("one")} focused shown />,
      );
    });
    connect("one");
    expect(container.textContent).not.toContain("statement.pdf");
    expect(button(container, "Share")).toBeUndefined();

    // Cache clearing on app sign-out while unmounted empties both list and disk.
    sendFile("done-2", "invoice.pdf", "one", true);
    const nextStore = hostedDownloadsFor(nextBrowser);
    expect(nextStore.ready?.name).toBe("invoice.pdf");
    expect(fileDirs()).toHaveLength(1);
    act(() => root.render(null));
    clearHostedDownloadCache();
    expect(nextStore.ready).toBeNull();
    expect(fileDirs()).toHaveLength(0);
    await act(async () => {
      root.render(
        <NativeFrame browser={nextBrowser} tabId={nextBrowser.id("one")} focused shown />,
      );
    });
    connect("one");
    expect(container.textContent).not.toContain("invoice.pdf");
    expect(button(container, "Share")).toBeUndefined();

    // Switching to another signed-in client clears the previous client's list and disk too.
    sendFile("done-3", "notes.pdf", "one", true);
    const keptStore = hostedDownloadsFor(nextBrowser);
    expect(fileDirs()).toHaveLength(1);
    act(() => root.render(null));
    await act(async () => {
      root.render(
        <NativeFrame browser={thirdBrowser} tabId={thirdBrowser.id("one")} focused shown />,
      );
    });
    connect("one");
    expect(keptStore.ready).toBeNull();
    expect(fileDirs()).toHaveLength(0);
    expect(container.textContent).not.toContain("notes.pdf");
    expect(button(container, "Share")).toBeUndefined();
  } finally {
    act(() => root.unmount());
    firstClient.dispose();
    nextClient.dispose();
    thirdClient.dispose();
  }
});

it("keeps a finished download when the browser sleeps or closes, and offers it when a page is open", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const browser = makeBrowser(client);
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
  tabs.replaceCurrent({
    layout: { revision: tabs.layout.revision + 1, items: [{ kind: "tab", tabId, pinned: true }] },
    complete: true,
    tabs: [tab],
  });
  try {
    await act(async () =>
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
          onSwitchTab={vi.fn()}
          onTyping={vi.fn()}
          onViewing={vi.fn()}
        />,
      ),
    );
    connect("one", ["one"]);
    sendFile("sleep-1", "summary.pdf", "one", true);
    expect(button(container, "Share")).toBeDefined();

    // Sleep unmounts NativeFrame while keeping the finished file on disk and in the held list.
    await act(async () => client.patchLocalTab(tabId, { state: "asleep" }));
    expect(container.textContent).toContain("This page has closed.");
    expect(fileDirs()).toHaveLength(1);

    // Waking the tab brings the bar back; closing the browser still keeps the file offered.
    await act(async () => client.patchLocalTab(tabId, { state: "open" }));
    expect(container.textContent).toContain("summary.pdf");
    expect(button(container, "Share")).toBeDefined();
    act(() => browser.frame.signOut(true));
    expect(container.textContent).toContain("This browser has closed.");
    expect(container.textContent).toContain("summary.pdf");
    expect(button(container, "Share")).toBeDefined();

    // A replacement browser in the same session still offers the held file.
    const replacement = makeBrowser(client, "cloud-2");
    await act(async () => {
      root.render(
        <NativeFrame browser={replacement} tabId={replacement.id("one")} focused shown />,
      );
    });
    connect("one", ["one"]);
    expect(container.textContent).toContain("summary.pdf");
    await act(async () => button(container, "Share")!.click());
    expect(native.share).toHaveBeenCalledOnce();
    expect(fileDirs()).toHaveLength(0);
  } finally {
    act(() => root.unmount());
    client.dispose();
  }
});

it("keeps a finished file after a failed share, enforces the three-file limit, and lets all three be handled in turn", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const client = new MockHostClient({ latencyMs: 0 });
  const browser = makeBrowser(client);
  try {
    await act(async () => {
      root.render(<NativeFrame browser={browser} tabId={browser.id("one")} focused shown />);
    });
    connect("one");
    sendFile("f1", "first.pdf", "one", true);

    native.share.mockRejectedValueOnce(new Error("busy"));
    await act(async () => button(container, "Share")!.click());
    expect(container.textContent).toContain("Couldn’t share first.pdf");
    expect(fileDirs()).toHaveLength(1);

    sendFile("f2", "second.pdf", "one", true);
    sendFile("f3", "third.pdf", "one", true);
    expect(fileDirs()).toHaveLength(3);

    // A fourth download is refused while three finished files are held.
    sendFile("f4", "fourth.pdf", "one", true);
    expect(fileDirs()).toHaveLength(3);
    expect(hostedDownloadsFor(browser).error).toBe("Finish another download first.");

    // All three held files stay visible and actionable one after another, without a stale error after.
    expect(container.textContent).toContain("Couldn’t share first.pdf");
    act(() => button(container, "Dismiss")!.click());
    expect(fileDirs()).toHaveLength(2);
    expect(container.textContent).toContain("second.pdf");

    await act(async () => button(container, "Share")!.click());
    expect(fileDirs()).toHaveLength(1);
    expect(container.textContent).toContain("third.pdf");

    act(() => button(container, "Dismiss")!.click());
    expect(fileDirs()).toHaveLength(0);
    expect(button(container, "Share")).toBeUndefined();
    expect(container.textContent).not.toContain("Finish another download first.");

    // Now that room is free, another download succeeds.
    sendFile("f4", "fourth.pdf", "one", true);
    expect(fileDirs()).toHaveLength(1);
    expect(container.textContent).toContain("fourth.pdf");
  } finally {
    act(() => root.unmount());
    client.dispose();
  }
});
