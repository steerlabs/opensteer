import { EventEmitter } from "node:events";
import type { OnBeforeRequestListenerDetails, Session, WebContents } from "electron";
import { shell } from "electron";
import type { DesktopConfiguration } from "../config.js";
import type { DesktopDownloads } from "../downloads/desktop-downloads.js";
import { DesktopAppOriginPolicy, type AttachedHost } from "./navigation-policy.js";
import { desktopBridgeChannels } from "../bridge/desktop-bridge-channels.js";
import { expect, it, vi } from "vitest";
import {
  configureDesktopSession,
  configureDesktopWindowNavigation,
  createElectronAppWindow,
  desktopWindowForContents,
  ElectronWindowFactory,
  isDesktopWindowFullScreen,
} from "./electron-window.js";

const pageLoad = vi.hoisted(() => ({ next: Promise.resolve() }));

vi.mock("electron", () => ({
  app: { getVersion: () => "0.1.0" },
  shell: { openExternal: vi.fn(async () => undefined) },
  BaseWindow: class extends EventEmitter {
    contentView = { addChildView: vi.fn(), setBackgroundColor: vi.fn() };
    getContentBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
    isDestroyed = vi.fn(() => false);
    isFullScreen = vi.fn(() => false);
    show = vi.fn();
  },
  WebContentsView: class {
    webContents = Object.assign(new EventEmitter(), {
      isDestroyed: vi.fn(() => false),
      loadURL: vi.fn(() => pageLoad.next),
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    });
    setBackgroundColor = vi.fn();
    setBounds = vi.fn();
  },
}));

it("paints the window ground inside the compositor beneath the transparent app view", () => {
  const window = createElectronAppWindow({ backgroundColor: "#080808" }, {});
  const ground = vi.mocked(window.contentView.setBackgroundColor);
  const attach = vi.mocked(window.contentView.addChildView);
  expect(ground).toHaveBeenCalledWith("#080808");
  expect(vi.mocked(window.appView.setBackgroundColor)).toHaveBeenCalledWith("#00000000");
  expect(ground.mock.invocationCallOrder[0]).toBeLessThan(attach.mock.invocationCallOrder[0]!);
});

it("forwards native full-screen transitions to the app view while it is alive", () => {
  const window = createElectronAppWindow({ backgroundColor: "#080808" }, {});
  const send = vi.mocked(window.webContents.send);
  const isDestroyed = vi.mocked(window.webContents.isDestroyed);

  window.emit("enter-full-screen");
  window.emit("leave-full-screen");
  expect(send).toHaveBeenNthCalledWith(1, desktopBridgeChannels.windowFullScreenChanged, true);
  expect(send).toHaveBeenNthCalledWith(2, desktopBridgeChannels.windowFullScreenChanged, false);

  isDestroyed.mockReturnValue(true);
  window.emit("enter-full-screen");
  expect(send).toHaveBeenCalledTimes(2);
});

it("resolves the owning app window and reports its native full-screen state", () => {
  const window = createElectronAppWindow({ backgroundColor: "#080808" }, {});
  expect(desktopWindowForContents(window.webContents)).toBe(window);
  expect(isDesktopWindowFullScreen(desktopWindowForContents(window.webContents))).toBe(false);

  vi.mocked(window.isFullScreen).mockReturnValue(true);
  expect(isDesktopWindowFullScreen(desktopWindowForContents(window.webContents))).toBe(true);

  vi.mocked(window.isDestroyed).mockReturnValue(true);
  expect(isDesktopWindowFullScreen(desktopWindowForContents(window.webContents))).toBe(false);
  expect(isDesktopWindowFullScreen(null)).toBe(false);
});

it("handles Quit from the window but leaves the system logout shortcut alone", async () => {
  const quit = vi.fn();
  const factory = new ElectronWindowFactory(
    { mode: "production" } as unknown as DesktopConfiguration,
    { bridgeToken: "token", preloadPath: "/preload.cjs", quit },
  );
  const main = factory.create(() => undefined, { show: true });
  await main.loaded;
  const event = { preventDefault: vi.fn() };
  const input = {
    type: "keyDown",
    key: "q",
    meta: process.platform === "darwin",
    control: process.platform !== "darwin",
    alt: false,
  };
  main.window.webContents.emit("before-input-event", event, { ...input, shift: true });
  expect(quit).not.toHaveBeenCalled();
  main.window.webContents.emit("before-input-event", event, { ...input, shift: false });
  expect(quit).toHaveBeenCalledOnce();
  expect(event.preventDefault).toHaveBeenCalledOnce();
});

it("shows a foreground window before its page loads and keeps a login launch hidden", async () => {
  let finishLoading!: () => void;
  pageLoad.next = new Promise((resolve) => {
    finishLoading = resolve;
  });
  const factory = new ElectronWindowFactory(
    { mode: "production" } as unknown as DesktopConfiguration,
    { bridgeToken: "token", preloadPath: "/preload.cjs", quit: vi.fn() },
  );
  const foreground = factory.create(() => undefined, { show: true });
  const login = factory.create(() => undefined, { show: false });
  expect(vi.mocked(foreground.window.show)).toHaveBeenCalledOnce();
  expect(vi.mocked(login.window.show)).not.toHaveBeenCalled();
  finishLoading();
  await Promise.all([foreground.loaded, login.loaded]);
  expect(vi.mocked(login.window.show)).not.toHaveBeenCalled();
});

it("hands only HTTP(S) links from the focused published-app frame back to the page, never to the system", () => {
  const appUrl = `opensteer-app://view/v1/plugin-pages/app_11111111-1111-4111-8111-111111111111/dark/${"a".repeat(43)}/#chart`;
  const contents = {
    focusedFrame: { url: appUrl },
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    send: vi.fn(),
    isDestroyed: () => false,
  };
  configureDesktopWindowNavigation(
    contents as unknown as WebContents,
    new DesktopAppOriginPolicy(),
  );
  const handler = contents.setWindowOpenHandler.mock.calls[0]![0] as Parameters<
    WebContents["setWindowOpenHandler"]
  >[0];
  const open = (url: string) =>
    handler({
      url,
      frameName: "",
      features: "",
      disposition: "foreground-tab",
      referrer: { url: "", policy: "no-referrer" },
    });
  for (const url of ["https://example.com/", "http://example.com/"]) {
    expect(open(url)).toEqual({ action: "deny" });
    expect(contents.send).toHaveBeenLastCalledWith(desktopBridgeChannels.appLink, {
      url,
      source: appUrl,
    });
  }
  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "app://opensteer",
    "opensteer-app://view",
  ])
    open(url);
  contents.focusedFrame.url = "app://opensteer";
  open("https://example.com/untrusted-source");
  expect(contents.send).toHaveBeenCalledTimes(2);
  expect(shell.openExternal).not.toHaveBeenCalled();
});

it("keeps only same-prefix app frame navigations inside the renderer", () => {
  const prefix = `opensteer-app://view/v1/plugin-pages/app_11111111-1111-4111-8111-111111111111/dark/${"a".repeat(43)}/`;
  const contents = {
    focusedFrame: { url: prefix },
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    send: vi.fn(),
    isDestroyed: () => false,
  };
  configureDesktopWindowNavigation(
    contents as unknown as WebContents,
    new DesktopAppOriginPolicy(),
  );
  const guard = contents.on.mock.calls.find(
    ([name]) => name === "will-frame-navigate",
  )![1] as (event: { frame: { url: string }; url: string; preventDefault: () => void }) => void;
  for (const [url, denied] of [
    [prefix + "settings", false],
    [prefix + "#details", false],
    ["app://opensteer/", true],
    ["https://host/v1/rpc/bootstrap.get", true],
  ] as const) {
    const preventDefault = vi.fn();
    guard({ frame: { url: prefix }, url, preventDefault });
    expect(preventDefault.mock.calls.length).toBe(denied ? 1 : 0);
  }
});

it("decides the app's own files without waiting on the attached Host", async () => {
  let listener!: (
    details: Pick<OnBeforeRequestListenerDetails, "url" | "resourceType">,
    callback: (response: { cancel: boolean }) => void,
  ) => void;
  const session = new Proxy(
    {
      getPreloadScripts: () => [],
      webRequest: {
        onBeforeRequest: (_filter: unknown, handler: typeof listener) => (listener = handler),
      },
    },
    { get: (target, name) => Reflect.get(target, name) ?? vi.fn() },
  );
  let attach!: (host: AttachedHost) => void;
  const attachedHost = vi.fn(() => new Promise<AttachedHost>((resolve) => (attach = resolve)));
  configureDesktopSession(
    session as unknown as Session,
    new DesktopAppOriginPolicy(),
    null,
    { accept: vi.fn() } as unknown as DesktopDownloads,
    attachedHost,
  );
  const ownFile = vi.fn();
  listener({ url: "app://opensteer/index.html", resourceType: "mainFrame" }, ownFile);
  expect(ownFile).toHaveBeenCalledExactlyOnceWith({ cancel: false });
  expect(attachedHost).not.toHaveBeenCalled();
  const appFrame = vi.fn();
  listener({ url: `http://${"a".repeat(26)}.localhost:4310/`, resourceType: "subFrame" }, appFrame);
  expect(appFrame).not.toHaveBeenCalled();
  attach({ origin: "http://127.0.0.1:4310" });
  await vi.waitFor(() => expect(appFrame).toHaveBeenCalledExactlyOnceWith({ cancel: false }));
});

it("reports a request no window made, which the window's session always refuses", () => {
  let listener!: (
    details: Pick<OnBeforeRequestListenerDetails, "url" | "resourceType" | "webContentsId">,
    callback: (response: { cancel: boolean }) => void,
  ) => void;
  const session = new Proxy(
    {
      getPreloadScripts: () => [],
      webRequest: {
        onBeforeRequest: (_filter: unknown, handler: typeof listener) => (listener = handler),
      },
    },
    { get: (target, name) => Reflect.get(target, name) ?? vi.fn() },
  );
  const onWindowlessRefusal = vi.fn();
  configureDesktopSession(
    session as unknown as Session,
    new DesktopAppOriginPolicy(),
    null,
    { accept: vi.fn() } as unknown as DesktopDownloads,
    undefined,
    undefined,
    onWindowlessRefusal,
  );
  // `net.fetch` from the main process: no webContents, refused, and reported by origin only.
  const mainProcess = vi.fn();
  listener(
    { url: "https://github.com/steerlabs/opensteer/releases.atom?token=x", resourceType: "other" },
    mainProcess,
  );
  expect(mainProcess).toHaveBeenCalledExactlyOnceWith({ cancel: true });
  expect(onWindowlessRefusal).toHaveBeenCalledExactlyOnceWith("https://github.com");
  // A window's own refused request is the policy working, not a misrouted caller.
  const fromWindow = vi.fn();
  listener({ url: "https://tracker.example/", resourceType: "xhr", webContentsId: 1 }, fromWindow);
  expect(fromWindow).toHaveBeenCalledExactlyOnceWith({ cancel: true });
  // A windowless request the policy admits is not reported either.
  const admitted = vi.fn();
  listener({ url: "app://opensteer/index.html", resourceType: "other" }, admitted);
  expect(admitted).toHaveBeenCalledExactlyOnceWith({ cancel: false });
  expect(onWindowlessRefusal).toHaveBeenCalledTimes(1);
});

it("leaves a frame an app embeds to the network policy", () => {
  const origin = `http://${"a".repeat(26)}.localhost:4310`;
  const policy = new DesktopAppOriginPolicy();
  policy.setAttachedHost({ origin: "http://127.0.0.1:4310" });
  const contents = {
    focusedFrame: { url: origin },
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    send: vi.fn(),
    isDestroyed: () => false,
  };
  configureDesktopWindowNavigation(contents as unknown as WebContents, policy);
  const redirect = contents.on.mock.calls.find(([name]) => name === "will-redirect")![1] as (
    event: unknown,
  ) => void;
  const preventDefault = vi.fn();
  redirect({
    isMainFrame: false,
    frame: { url: "https://maps.test/", parent: { url: origin } },
    url: "https://maps.test/embed",
    preventDefault,
  });
  expect(preventDefault).not.toHaveBeenCalled();
  expect(
    policy.allowsNetworkRequest("https://maps.test/embed", {
      url: origin,
      resourceType: "subFrame",
      initiatorOrigin: origin,
    }),
  ).toBe(true);
  expect(
    policy.allowsNetworkRequest("https://maps.test/embed", {
      url: "app://opensteer/",
      resourceType: "subFrame",
      initiatorOrigin: "app://opensteer",
    }),
  ).toBe(false);
});

it("lets a networked Home's app entry redirect when the Host was learned after the frame started", () => {
  // The real order on a first open: the frame starts its navigation, THEN the request resolves
  // the attached Host (configureDesktopSession's onBeforeRequest fills the policy), THEN the
  // Home's entry answers 303. A decision taken when the navigation started, before the policy
  // knew the Host, cancelled that redirect and left the view at "Loading app…" for good.
  const suffix = "cc-00000000-0000-4000-8000-000000000001.apps.example.net";
  const origin = `https://${"a".repeat(26)}.${suffix}`;
  const policy = new DesktopAppOriginPolicy();
  const contents = {
    focusedFrame: null,
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    send: vi.fn(),
    isDestroyed: () => false,
  };
  configureDesktopWindowNavigation(contents as unknown as WebContents, policy);
  const handler = (name: string) => contents.on.mock.calls.find(([event]) => event === name)![1];
  const start = handler("did-start-navigation") as (event: {
    isMainFrame: boolean;
    frame: { url: string };
    url: string;
  }) => void;
  const redirect = handler("will-redirect") as (event: {
    isMainFrame: boolean;
    frame: { url: string };
    url: string;
    preventDefault: () => void;
  }) => void;
  const frame = { url: "" };
  start({ isMainFrame: false, frame, url: `${origin}/?opensteer-ticket=${"t".repeat(43)}` });
  policy.setAttachedHost({
    origin: "https://cc-00000000-0000-4000-8000-000000000001.home.example.test",
    appHostSuffix: suffix,
  });
  const entryRedirect = vi.fn();
  redirect({ isMainFrame: false, frame, url: `${origin}/`, preventDefault: entryRedirect });
  expect(entryRedirect).not.toHaveBeenCalled();
  // A frame that started somewhere that is no app of the attached Home still may not redirect.
  const stranger = { url: "" };
  start({ isMainFrame: false, frame: stranger, url: "https://elsewhere.example/start" });
  const strangerRedirect = vi.fn();
  redirect({
    isMainFrame: false,
    frame: stranger,
    url: `${origin}/`,
    preventDefault: strangerRedirect,
  });
  expect(strangerRedirect).toHaveBeenCalledOnce();
});

it("keeps real-origin redirects inside the app and opens departures externally", () => {
  const origin = `http://${"a".repeat(26)}.localhost:4310`;
  const policy = new DesktopAppOriginPolicy();
  policy.setAttachedHost({ origin: "http://127.0.0.1:4310" });
  const contents = {
    focusedFrame: { url: origin },
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    send: vi.fn(),
    isDestroyed: () => false,
  };
  configureDesktopWindowNavigation(contents as unknown as WebContents, policy);
  const redirect = contents.on.mock.calls.find(
    ([name]) => name === "will-redirect",
  )![1] as (event: {
    isMainFrame: boolean;
    frame: { url: string };
    url: string;
    preventDefault: () => void;
  }) => void;
  const start = contents.on.mock.calls.find(
    ([name]) => name === "did-start-navigation",
  )![1] as (event: { isMainFrame: boolean; frame: { url: string }; url: string }) => void;
  const pendingFrame = { url: "about:blank" };
  start({ isMainFrame: false, frame: pendingFrame, url: origin });
  const initialRedirect = vi.fn();
  redirect({
    isMainFrame: false,
    frame: pendingFrame,
    url: origin + "/login",
    preventDefault: initialRedirect,
  });
  expect(initialRedirect).not.toHaveBeenCalled();
  for (const [url, denied] of [
    [origin + "/next", false],
    ["https://external.test", true],
    ["app://opensteer", true],
  ] as const) {
    const preventDefault = vi.fn();
    redirect({ isMainFrame: false, frame: { url: origin }, url, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(denied ? 1 : 0);
  }
  expect(contents.send).toHaveBeenCalledExactlyOnceWith(desktopBridgeChannels.appLink, {
    url: "https://external.test",
    source: origin,
  });
  expect(shell.openExternal).not.toHaveBeenCalled();
});

it("leaves a superseded Home UI entry load alone when entry.failed returns null", async () => {
  pageLoad.next = Promise.reject(new Error("ERR_ABORTED (-3)"));
  const failed = vi.fn(() => null);
  const factory = new ElectronWindowFactory(
    { mode: "production" } as unknown as DesktopConfiguration,
    {
      bridgeToken: "token",
      preloadPath: "/preload.cjs",
      quit: vi.fn(),
      entry: {
        url: async () => "app://home-ui-00000000-0000-4000-8000-00000000000a/",
        failed,
      },
    },
  );
  const created = factory.create(() => undefined, { show: false });
  // Attach isDestroyed/destroy on mock window so ElectronWindowFactory can inspect it.
  Object.assign(created.window, { isDestroyed: () => false, destroy: vi.fn() });
  await expect(created.loaded).resolves.toBeUndefined();
  expect(failed).toHaveBeenCalledOnce();
  expect(vi.mocked(created.window.webContents.loadURL)).toHaveBeenCalledOnce();
  expect(
    (created.window as unknown as { destroy: ReturnType<typeof vi.fn> }).destroy,
  ).not.toHaveBeenCalled();
  pageLoad.next = Promise.resolve();
});
