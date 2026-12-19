import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
const ipcListeners = new Map<string, (...args: unknown[]) => unknown>();
const appEvents = new EventEmitter();
const frames = new Map<string, Electron.WebFrameMain>();

class FakeNotification extends EventEmitter {
  static all: FakeNotification[] = [];
  static isSupported = () => true;
  static show = vi.fn();
  readonly show = FakeNotification.show;
  readonly close = vi.fn(() => this.emit("close"));

  readonly options: Electron.NotificationConstructorOptions;

  constructor(options: Electron.NotificationConstructorOptions) {
    super();
    this.options = options;
    FakeNotification.all.push(this);
  }
}

class FakeBaseWindow extends EventEmitter {
  static nextId = 100;
  static all: FakeBaseWindow[] = [];
  readonly id = FakeBaseWindow.nextId++;
  #destroyed = false;
  #focused = true;
  constructor() {
    super();
    FakeBaseWindow.all.push(this);
  }
  static fromWebContents(contents: Electron.WebContents) {
    return FakeBaseWindow.all.find((window) => window === Reflect.get(contents, "owner")) ?? null;
  }
  static getAllWindows() {
    return FakeBaseWindow.all;
  }
  isDestroyed() {
    return this.#destroyed;
  }
  isFocused() {
    return this.#focused;
  }
  isFullScreen() {
    return false;
  }
  isMaximized() {
    return false;
  }
  isMinimized() {
    return false;
  }
  isAlwaysOnTop() {
    return false;
  }
  getPosition() {
    return [0, 0];
  }
  getSize() {
    return [1280, 800];
  }
  getBounds() {
    return { x: 0, y: 0, width: 1280, height: 800 };
  }
  getContentBounds() {
    return { x: 0, y: 0, width: 1280, height: 800 };
  }
  maximize() {}
  minimize() {}
  restore() {}
  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.emit("closed");
  }
}

class FakeBrowserWindow extends FakeBaseWindow {
  readonly show = vi.fn();
  readonly setContentBounds = vi.fn();
  readonly useContentSize: boolean | undefined;
  readonly webContents: ReturnType<typeof createFakeWebContents>;

  constructor(options: Electron.BrowserWindowConstructorOptions) {
    super();
    this.useContentSize = options.useContentSize;
    let url = "about:blank";
    this.webContents = Object.assign(
      createFakeWebContents(this.id + 1_000, url, "", options.webPreferences!.session!),
      {
        getURL: () => url,
        loadURL: async (next: string) => {
          url = next;
        },
        setWindowOpenHandler: vi.fn(),
        isDevToolsOpened: () => false,
      },
    );
  }

  override destroy() {
    this.webContents.emit("destroyed");
    super.destroy();
  }
}

const decodeDataUrl = vi.fn((): Pick<Electron.NativeImage, "isEmpty" | "getSize"> => ({
  isEmpty: () => true,
  getSize: () => ({ width: 0, height: 0 }),
}));

vi.mock("electron", () => ({
  app: Object.assign(appEvents, {
    getName: () => "Opensteer",
    getGPUInfo: async () => ({}),
    getGPUFeatureStatus: () => ({ webgl: "enabled" }),
  }),
  BaseWindow: FakeBaseWindow,
  BrowserWindow: FakeBrowserWindow,
  screen: {
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
  },
  Menu: class {
    append() {}
    popup() {}
  },
  MenuItem: class {},
  Notification: FakeNotification,
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => ipcHandlers.set(channel, fn),
    on: (channel: string, fn: (...args: unknown[]) => unknown) => ipcListeners.set(channel, fn),
  },
  nativeImage: {
    createEmpty: () => ({ isEmpty: () => true, resize: () => ({ isEmpty: () => true }) }),
    createFromBuffer: () => ({ isEmpty: () => true, resize: () => ({ isEmpty: () => true }) }),
    createFromPath: () => ({ isEmpty: () => true, resize: () => ({ isEmpty: () => true }) }),
    createFromDataURL: decodeDataUrl,
  },
  webFrameMain: { fromId: (pid: number, rid: number) => frames.get(`${pid}:${rid}`) ?? null },
}));

const { ExtensionContexts } = await import("./extension-contexts.js");
const { OffscreenDocuments } = await import("./offscreen.js");
const { ExtensionNotifications } = await import("./notifications.js");
const { ExtensionWebNavigation } = await import("./web-navigation.js");
const { ExtensionRouter, EXTENSION_CALL_CHANNEL, EXTENSION_LISTEN_CHANNEL } =
  await import("./extension-router.js");
const { ChromeExtensionApis } = await import("./chrome-apis.js");
const { WebStoreController, CHROME_WEB_STORE_ORIGIN } = await import("./web-store.js");

const extMinimalId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const extPrivilegedId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function createFakeSession() {
  const extensionsMap = new Map<string, Electron.Extension>();
  const extEmitter = new EventEmitter();
  const cookiesEmitter = new EventEmitter();
  const swEmitter = new EventEmitter();
  const cookiesStore = [
    {
      name: "sid",
      value: "secret-bank",
      domain: "bank.test",
      path: "/",
      secure: true,
      httpOnly: true,
    },
    {
      name: "pref",
      value: "dark",
      domain: "example.com",
      path: "/",
      secure: true,
      httpOnly: false,
    },
  ];

  const session = {
    isPersistent: () => true,
    getPreloadScripts: () => [],
    registerPreloadScript: vi.fn(),
    unregisterPreloadScript: vi.fn(),
    extensions: Object.assign(extEmitter, {
      getExtension: (id: string) => extensionsMap.get(id) ?? null,
      getAllExtensions: () => [...extensionsMap.values()],
      removeExtension: (id: string) => {
        const ext = extensionsMap.get(id);
        if (ext) {
          extensionsMap.delete(id);
          extEmitter.emit("extension-unloaded", {}, ext);
        }
      },
      _add: (ext: Electron.Extension) => {
        extensionsMap.set(ext.id, ext);
        extEmitter.emit("extension-loaded", {}, ext);
      },
    }),
    cookies: Object.assign(cookiesEmitter, {
      get: vi.fn(async (filter: { url?: string }) => {
        if (!filter.url) return cookiesStore;
        const host = new URL(filter.url).hostname;
        return cookiesStore.filter((c) => c.domain === host);
      }),
      set: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    }),
    serviceWorkers: Object.assign(swEmitter, {
      getAllRunning: vi.fn((): Record<number, object> => ({})),
      getWorkerFromVersionID: vi.fn(
        (_versionId: number): Electron.ServiceWorkerMain | null => null,
      ),
      startWorkerForScope: vi.fn(async (scope: string) => ({ scope, send: vi.fn() })),
    }),
  };
  return { session: session as unknown as Electron.Session, raw: session };
}

function createFakeWebContents(id: number, url: string, title: string, session: Electron.Session) {
  const frameSend = vi.fn();
  const mainFrame = {
    url,
    origin: new URL(url).origin,
    framesInSubtree: [],
    isDestroyed: () => false,
    send: frameSend,
  };
  const wc = Object.assign(new EventEmitter(), {
    id,
    session,
    audioMuted: false,
    mainFrame,
    isDestroyed: () => false,
    isLoading: () => false,
    isCurrentlyAudible: () => false,
    getURL: () => url,
    getTitle: () => title,
    send: frameSend,
    insertCSS: vi.fn(async () => ""),
    loadURL: vi.fn(async () => undefined),
    setAudioMuted: vi.fn(),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    navigationHistory: { goBack: vi.fn(), goForward: vi.fn() },
  });
  return wc as unknown as Electron.WebContents & {
    send: ReturnType<typeof vi.fn>;
    mainFrame: typeof mainFrame;
  };
}

function frameEvent(origin: string, wc: Electron.WebContents) {
  const frame = (
    wc as unknown as {
      mainFrame: { origin: string; isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> };
    }
  ).mainFrame;
  frame.origin = origin;
  return {
    type: "frame",
    sender: wc,
    senderFrame: frame,
  } as unknown as Electron.IpcMainInvokeEvent & Electron.IpcMainEvent;
}

describe("ExtensionRouter and ChromeExtensionApis security boundaries", () => {
  beforeEach(() => {
    FakeBaseWindow.all = [];
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("derives extension identity from senderFrame.origin and rejects web origins", async () => {
    const { session, raw } = createFakeSession();
    raw.extensions._add({
      id: extMinimalId,
      name: "Minimal",
      version: "1.0.0",
      path: "/tmp/minimal",
      url: `chrome-extension://${extMinimalId}/`,
      manifest: { manifest_version: 3, name: "Minimal", version: "1.0.0", permissions: [] },
    } as Electron.Extension);

    const router = new ExtensionRouter(session);
    const sharedWindow = new FakeBaseWindow() as unknown as Electron.BaseWindow;
    const apis = new ChromeExtensionApis({
      contexts: new ExtensionContexts(),
      session,
      router,
      sharedWindow,
      openTab: () => createFakeWebContents(99, "https://example.com/", "New", session),
      createExtensionWindow: () => new FakeBaseWindow() as unknown as Electron.BaseWindow,
      closeExtensionWindow: () => false,
      onActionChanged: () => undefined,
      isClosed: () => false,
      canAccessCookies: () => true,
    });

    const webPage = createFakeWebContents(10, "https://evil.test/", "Evil", session);
    await expect(
      router.dispatchCall(frameEvent("https://evil.test", webPage), "tabs.query", [{}]),
    ).rejects.toThrow(/Unauthorized/u);

    const extPage = createFakeWebContents(
      11,
      `chrome-extension://${extMinimalId}/popup.html`,
      "Popup",
      session,
    );
    const tabs = await router.dispatchCall(
      frameEvent(`chrome-extension://${extMinimalId}`, extPage),
      "tabs.query",
      [{}],
    );
    expect(Array.isArray(tabs)).toBe(true);

    apis.dispose();
    router.dispose();
  });

  it("enforces cookie permissions, host permissions, tab redaction, and blocks permissions.request escalation", async () => {
    const { session, raw } = createFakeSession();
    raw.extensions._add({
      id: extMinimalId,
      name: "No Perms",
      version: "1.0.0",
      path: "/tmp/minimal",
      url: `chrome-extension://${extMinimalId}/`,
      manifest: {
        manifest_version: 3,
        name: "No Perms",
        version: "1.0.0",
        permissions: ["storage"],
        optional_permissions: ["cookies"],
        optional_host_permissions: ["https://example.com/*"],
      },
    } as Electron.Extension);
    raw.extensions._add({
      id: extPrivilegedId,
      name: "Example Only",
      version: "1.0.0",
      path: "/tmp/priv",
      url: `chrome-extension://${extPrivilegedId}/`,
      manifest: {
        manifest_version: 3,
        name: "Example Only",
        version: "1.0.0",
        permissions: ["cookies"],
        host_permissions: ["https://example.com/*"],
      },
    } as Electron.Extension);

    const router = new ExtensionRouter(session);
    const sharedWindow = new FakeBaseWindow() as unknown as Electron.BaseWindow;
    const apis = new ChromeExtensionApis({
      contexts: new ExtensionContexts(),
      session,
      router,
      sharedWindow,
      openTab: () => createFakeWebContents(99, "https://example.com/", "New", session),
      createExtensionWindow: () => new FakeBaseWindow() as unknown as Electron.BaseWindow,
      closeExtensionWindow: () => false,
      onActionChanged: () => undefined,
      isClosed: () => false,
      canAccessCookies: () => true,
    });

    const bankTab = createFakeWebContents(21, "https://bank.test/dashboard", "My Bank", session);
    const exampleTab = createFakeWebContents(
      22,
      "https://example.com/home",
      "Example Home",
      session,
    );
    apis.addTab(
      {
        contents: bankTab,
        open: () => bankTab,
        close: () => undefined,
        presentedWindow: () => sharedWindow,
      },
      sharedWindow,
    );
    apis.addTab(
      {
        contents: exampleTab,
        open: () => exampleTab,
        close: () => undefined,
        presentedWindow: () => sharedWindow,
      },
      sharedWindow,
    );

    const minFrame = frameEvent(
      `chrome-extension://${extMinimalId}`,
      createFakeWebContents(30, `chrome-extension://${extMinimalId}/p.html`, "P", session),
    );
    const privFrame = frameEvent(
      `chrome-extension://${extPrivilegedId}`,
      createFakeWebContents(31, `chrome-extension://${extPrivilegedId}/p.html`, "P", session),
    );

    // 1. Minimal extension cannot access cookies or webNavigation or notifications.
    await expect(router.dispatchCall(minFrame, "cookies.getAll", [{}])).rejects.toThrow(
      /"cookies" permission/u,
    );
    await expect(
      router.dispatchCall(minFrame, "webNavigation.getAllFrames", [{ tabId: 21 }]),
    ).rejects.toThrow(/"webNavigation" permission/u);
    await expect(
      router.dispatchCall(minFrame, "notifications.create", [{ title: "Hi", message: "Spam" }]),
    ).rejects.toThrow(/"notifications" permission/u);

    // 2. Extension with cookies + example.com host permission only sees example.com cookies, NEVER bank.test.
    const cookies = (await router.dispatchCall(privFrame, "cookies.getAll", [{}])) as {
      domain: string;
    }[];
    expect(cookies.map((c) => c.domain)).toEqual(["example.com"]);
    await expect(
      router.dispatchCall(privFrame, "cookies.get", [{ url: "https://bank.test/", name: "sid" }]),
    ).rejects.toThrow(/host permission/u);

    // 3. cookies.onChanged only reaches extensions authorized for that cookie's domain.
    const minListenerWc = createFakeWebContents(
      40,
      `chrome-extension://${extMinimalId}/bg.html`,
      "bg",
      session,
    );
    const privListenerWc = createFakeWebContents(
      41,
      `chrome-extension://${extPrivilegedId}/bg.html`,
      "bg",
      session,
    );
    router.registerListener(
      frameEvent(
        `chrome-extension://${extMinimalId}`,
        minListenerWc,
      ) as unknown as Electron.IpcMainEvent,
      "cookies.onChanged",
    );
    router.registerListener(
      frameEvent(
        `chrome-extension://${extPrivilegedId}`,
        privListenerWc,
      ) as unknown as Electron.IpcMainEvent,
      "cookies.onChanged",
    );

    raw.cookies.emit(
      "changed",
      {},
      { name: "sid", value: "top-secret", domain: "bank.test", path: "/", secure: true },
      "explicit",
      false,
    );
    expect(minListenerWc.send).not.toHaveBeenCalled();
    expect(privListenerWc.send).not.toHaveBeenCalled();

    raw.cookies.emit(
      "changed",
      {},
      { name: "pref", value: "dark", domain: "example.com", path: "/", secure: true },
      "explicit",
      false,
    );
    expect(minListenerWc.send).not.toHaveBeenCalled();
    expect(privListenerWc.send).toHaveBeenCalledTimes(1);

    // 4. Tab URL/title are stripped without `tabs` or host permission, and URL oracle query returns empty.
    const minTabs = (await router.dispatchCall(minFrame, "tabs.query", [{}])) as Record<
      string,
      unknown
    >[];
    expect(minTabs).toHaveLength(2);
    expect(minTabs[0]!.url).toBeUndefined();
    expect(minTabs[0]!.title).toBeUndefined();
    const oracleQuery = (await router.dispatchCall(minFrame, "tabs.query", [
      { url: "*://bank.test/*" },
    ])) as unknown[];
    expect(oracleQuery).toEqual([]);

    // 5. permissions.request never silently escalates and rejects undeclared origins.
    await expect(
      router.dispatchCall(minFrame, "permissions.request", [{ origins: ["<all_urls>"] }]),
    ).rejects.toThrow(/undeclared origin/u);
    const granted = await router.dispatchCall(minFrame, "permissions.request", [
      { permissions: ["cookies"], origins: ["https://example.com/*"] },
    ]);
    expect(granted).toBe(false);

    apis.dispose();
    router.dispose();
  });

  it("populates tabs on windows.create and emits windows.onRemoved exactly once", async () => {
    const { session, raw } = createFakeSession();
    raw.extensions._add({
      id: extPrivilegedId,
      name: "Win Ext",
      version: "1.0.0",
      path: "/tmp/win",
      url: `chrome-extension://${extPrivilegedId}/`,
      manifest: { manifest_version: 3, name: "Win Ext", version: "1.0.0", permissions: ["tabs"] },
    } as Electron.Extension);

    const router = new ExtensionRouter(session);
    const sharedWindow = new FakeBaseWindow() as unknown as Electron.BaseWindow;
    const extWins = new Set<FakeBaseWindow>();
    const apis = new ChromeExtensionApis({
      contexts: new ExtensionContexts(),
      session,
      router,
      sharedWindow,
      openTab: (url, _active, targetWindow) => {
        const wc = createFakeWebContents(
          Math.floor(Math.random() * 1000) + 50,
          url,
          "Tab",
          session,
        );
        apis.addTab(
          {
            contents: wc,
            open: () => wc,
            close: () => undefined,
            presentedWindow: () => targetWindow ?? sharedWindow,
          },
          targetWindow ?? sharedWindow,
        );
        return wc;
      },
      createExtensionWindow: (urls) => {
        const created = new FakeBaseWindow();
        extWins.add(created);
        apis.addWindow(created as unknown as Electron.BaseWindow);
        for (const url of urls) {
          const wc = createFakeWebContents(
            Math.floor(Math.random() * 1000) + 50,
            url,
            "WinTab",
            session,
          );
          apis.addTab(
            {
              contents: wc,
              open: () => wc,
              close: () => undefined,
              presentedWindow: () => created as unknown as Electron.BaseWindow,
            },
            created as unknown as Electron.BaseWindow,
          );
        }
        return created as unknown as Electron.BaseWindow;
      },
      closeExtensionWindow: (win) => {
        if (win === sharedWindow) return false;
        win.destroy();
        return true;
      },
      onActionChanged: () => undefined,
      isClosed: () => false,
      canAccessCookies: () => true,
    });

    const listenerWc = createFakeWebContents(
      42,
      `chrome-extension://${extPrivilegedId}/bg.html`,
      "bg",
      session,
    );
    router.registerListener(
      frameEvent(
        `chrome-extension://${extPrivilegedId}`,
        listenerWc,
      ) as unknown as Electron.IpcMainEvent,
      "windows.onRemoved",
    );

    const created = (await router.dispatchCall(
      frameEvent(`chrome-extension://${extPrivilegedId}`, listenerWc),
      "windows.create",
      [{ url: "https://example.com/pop" }],
    )) as { id: number; tabs: { url: string }[] };
    expect(created.tabs).toHaveLength(1);
    expect(created.tabs[0]!.url).toBe("https://example.com/pop");

    await router.dispatchCall(
      frameEvent(`chrome-extension://${extPrivilegedId}`, listenerWc),
      "windows.remove",
      [created.id],
    );
    const removedCalls = listenerWc.send.mock.calls.filter(
      (call: unknown[]) => call[0] === "opensteer-crx:event:windows.onRemoved",
    );
    expect(removedCalls).toHaveLength(1);

    apis.dispose();
    router.dispose();
  });

  it("isolates Chrome Web Store IPC to its extension-free Session and blocks lookalikes, subframes, and page uninstall", async () => {
    const { session: profileSession } = createFakeSession();
    const { session: storeSession } = createFakeSession();
    const dir = await mkdtemp(path.join(os.tmpdir(), "opensteer-cws-test-"));
    const controller = new WebStoreController({
      profileSession,
      storeSession,
      preloadPath: path.join(dir, "preload.cjs"),
      confirmInstall: vi.fn(async () => true),
      commitStagedInstall: vi.fn(),
    });
    try {
      const begin = ipcHandlers.get("opensteer-cws:beginInstall")!;
      const uninstall = ipcHandlers.get("opensteer-cws:uninstall")!;
      const profileStoreTab = createFakeWebContents(
        59,
        `${CHROME_WEB_STORE_ORIGIN}/detail/${extMinimalId}`,
        "Store in profile",
        profileSession,
      );
      const mainWc = createFakeWebContents(
        60,
        `${CHROME_WEB_STORE_ORIGIN}/detail/${extMinimalId}`,
        "Store",
        storeSession,
      );
      const lookalikeWc = createFakeWebContents(
        61,
        "https://chromewebstore.google.com.evil.test/",
        "Evil",
        storeSession,
      );

      // Even the real Store origin inside the profile's extension-loaded Session is rejected.
      const profileSessionResult = await begin(
        { sender: profileStoreTab, senderFrame: profileStoreTab.mainFrame },
        { id: extMinimalId, manifest: JSON.stringify({ manifest_version: 3, version: "1.0.0" }) },
      );
      expect(profileSessionResult).toBeUndefined();

      // Lookalike origin is ignored.
      const lookalikeResult = await begin(
        { sender: lookalikeWc, senderFrame: lookalikeWc.mainFrame },
        { id: extMinimalId, manifest: JSON.stringify({ manifest_version: 3, version: "1.0.0" }) },
      );
      expect(lookalikeResult).toBeUndefined();

      // Subframe on real store origin is ignored.
      const subframeResult = await begin(
        {
          sender: mainWc,
          senderFrame: { origin: CHROME_WEB_STORE_ORIGIN, isDestroyed: () => false },
        },
        { id: extMinimalId, manifest: JSON.stringify({ manifest_version: 3, version: "1.0.0" }) },
      );
      expect(subframeResult).toBeUndefined();

      // Page uninstall is always refused even from real top-level isolated Store frame.
      const uninstallResult = await uninstall(
        { sender: mainWc, senderFrame: mainWc.mainFrame },
        extMinimalId,
      );
      expect(uninstallResult).toBe("unknown_error");
    } finally {
      controller.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("blocks activeTab self-grant via action.openPopup, stops cross-extension event delivery after navigation, and gates cookies on profile admission", async () => {
    const { session, raw } = createFakeSession();
    raw.extensions._add({
      id: extMinimalId,
      name: "Minimal",
      version: "1.0.0",
      path: "/tmp/minimal",
      url: `chrome-extension://${extMinimalId}/`,
      manifest: {
        manifest_version: 3,
        name: "Minimal",
        version: "1.0.0",
        permissions: [],
        action: { default_title: "Min" },
      },
    } as Electron.Extension);
    raw.extensions._add({
      id: extPrivilegedId,
      name: "Cookie Ext",
      version: "1.0.0",
      path: "/tmp/priv",
      url: `chrome-extension://${extPrivilegedId}/`,
      manifest: {
        manifest_version: 3,
        name: "Cookie Ext",
        version: "1.0.0",
        permissions: ["cookies"],
        host_permissions: ["https://example.com/*"],
      },
    } as Electron.Extension);

    let admitted = false;
    const router = new ExtensionRouter(session);
    const sharedWindow = new FakeBaseWindow() as unknown as Electron.BaseWindow;
    const apis = new ChromeExtensionApis({
      contexts: new ExtensionContexts(),
      session,
      router,
      sharedWindow,
      openTab: () => createFakeWebContents(99, "https://example.com/", "New", session),
      createExtensionWindow: () => new FakeBaseWindow() as unknown as Electron.BaseWindow,
      closeExtensionWindow: () => false,
      onActionChanged: () => undefined,
      isClosed: () => false,
      canAccessCookies: () => admitted,
    });

    const bankTab = createFakeWebContents(21, "https://bank.test/account", "Bank", session);
    apis.addTab(
      {
        contents: bankTab,
        open: () => bankTab,
        close: () => undefined,
        presentedWindow: () => sharedWindow,
      },
      sharedWindow,
    );

    const minWc = createFakeWebContents(
      30,
      `chrome-extension://${extMinimalId}/p.html`,
      "P",
      session,
    );
    const minEvt = frameEvent(`chrome-extension://${extMinimalId}`, minWc);
    // action.openPopup cannot self-grant activeTab (and refuses when no popup is declared).
    await expect(router.dispatchCall(minEvt, "action.openPopup", [])).rejects.toThrow(/no popup/u);
    const tabsAfter = (await router.dispatchCall(minEvt, "tabs.query", [{}])) as Record<
      string,
      unknown
    >[];
    expect(tabsAfter[0]!.url).toBeUndefined();

    // Cookie IPC and events are blocked while profile is not admitted.
    const privWc = createFakeWebContents(
      31,
      `chrome-extension://${extPrivilegedId}/p.html`,
      "P",
      session,
    );
    const privEvt = frameEvent(`chrome-extension://${extPrivilegedId}`, privWc);
    await expect(router.dispatchCall(privEvt, "cookies.getAll", [{}])).rejects.toThrow(
      /unavailable/u,
    );
    router.registerListener(privEvt as unknown as Electron.IpcMainEvent, "cookies.onChanged");
    raw.cookies.emit(
      "changed",
      {},
      { name: "pref", value: "1", domain: "example.com", path: "/", secure: true },
      "explicit",
      false,
    );
    expect(privWc.send).not.toHaveBeenCalled();

    // Once admitted, partitioned selectors are rejected, and navigation to another extension stops delivery.
    admitted = true;
    await expect(
      router.dispatchCall(privEvt, "cookies.get", [
        {
          url: "https://example.com/",
          name: "pref",
          partitionKey: { topLevelSite: "https://example.com" },
        },
      ]),
    ).rejects.toThrow(/Partitioned/u);
    raw.cookies.emit(
      "changed",
      {},
      { name: "pref", value: "2", domain: "example.com", path: "/", secure: true },
      "explicit",
      false,
    );
    expect(privWc.send).toHaveBeenCalledTimes(1);

    // Frame navigates to a different extension: must NOT receive extPrivilegedId's cookie events.
    privWc.mainFrame.origin = `chrome-extension://${extMinimalId}`;
    raw.cookies.emit(
      "changed",
      {},
      { name: "pref", value: "3", domain: "example.com", path: "/", secure: true },
      "explicit",
      false,
    );
    expect(privWc.send).toHaveBeenCalledTimes(1);

    // Malformed permissions.request rejects instead of silently dropping invalid members.
    await expect(
      router.dispatchCall(minEvt, "permissions.request", [{ origins: [123] }]),
    ).rejects.toThrow(/non-empty strings/u);

    // Oversized / malformed action.setIcon is rejected before entering state.
    await expect(
      router.dispatchCall(minEvt, "action.setIcon", [{ imageData: "not-a-png-data-url" }]),
    ).rejects.toThrow(/Invalid or oversized/u);

    // tabs.insertCSS is strictly forbidden on the Chrome Web Store origin even with <all_urls>.
    const storeTab = createFakeWebContents(
      22,
      "https://chromewebstore.google.com/detail/test",
      "Chrome Web Store",
      session,
    );
    apis.addTab(
      {
        contents: storeTab,
        open: () => storeTab,
        close: () => undefined,
        presentedWindow: () => sharedWindow,
      },
      sharedWindow,
    );
    await expect(
      router.dispatchCall(privEvt, "tabs.insertCSS", [22, { code: "body { display:none }" }]),
    ).rejects.toThrow(/Chrome Web Store/u);

    apis.dispose();
    router.dispose();
  });
});

describe("MV3 extension runtime", () => {
  const origin = `chrome-extension://${extPrivilegedId}`;
  const workerScope = `${origin}/`;
  function extensionFixture(permissions: string[]) {
    const result = createFakeSession();
    const extension = {
      id: extPrivilegedId,
      name: "Fixture",
      path: "/extension",
      manifest: { permissions, background: { service_worker: "worker.js" } },
    } as unknown as Electron.Extension;
    result.raw.extensions._add(extension);
    return { ...result, extension };
  }

  function workerFor(session: Electron.Session, versionId = 12) {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const ipc = Object.assign(new EventEmitter(), {
      handle: (name: string, handler: (...args: unknown[]) => unknown) =>
        handlers.set(name, handler),
      removeHandler: (name: string) => handlers.delete(name),
    });
    const worker = { scope: workerScope, versionId, ipc, send: vi.fn(), isDestroyed: () => false };
    const event = {
      type: "service-worker" as const,
      session,
      serviceWorker: worker as unknown as Electron.ServiceWorkerMain,
    };
    return { event, worker, handlers, ipc };
  }

  it("discards deferred worker deliveries when the same extension unloads and reloads", async () => {
    const { session, raw, extension } = extensionFixture([]);
    const router = new ExtensionRouter(session);
    const { event, worker } = workerFor(session);
    raw.serviceWorkers.getAllRunning.mockReturnValue({ [worker.versionId]: {} });
    const pending = Promise.withResolvers<typeof worker>();
    raw.serviceWorkers.startWorkerForScope
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(worker);
    router.registerListener(event, "runtime.event");
    router.sendToExtension(extension.id, "runtime.event", "old");
    raw.extensions.removeExtension(extension.id);
    raw.extensions._add(extension);
    router.registerListener(event, "runtime.event");
    pending.resolve(worker);
    router.sendToExtension(extension.id, "runtime.event", "current");
    await Promise.resolve();
    expect(worker.send).toHaveBeenCalledExactlyOnceWith(
      "opensteer-crx:event:runtime.event",
      "current",
    );
    router.dispose();
  });

  it("holds a committed installation only for the current worker load", async () => {
    const { session, raw, extension } = extensionFixture([]);
    const router = new ExtensionRouter(session);
    const { event, worker } = workerFor(session);
    raw.serviceWorkers.getAllRunning.mockReturnValue({ [worker.versionId]: {} });
    raw.serviceWorkers.startWorkerForScope.mockResolvedValue(worker);
    router.sendToExtension(extension.id, "runtime.onInstalled", { reason: "install" });
    raw.extensions.removeExtension(extension.id);
    raw.extensions._add(extension);
    router.registerListener(event, "runtime.onInstalled");
    await Promise.resolve();
    expect(worker.send).not.toHaveBeenCalled();
    router.unregisterListener(event, "runtime.onInstalled");
    router.sendToExtension(extension.id, "runtime.onInstalled", {
      reason: "update",
      previousVersion: "1",
    });
    router.registerListener(event, "runtime.onInstalled");
    router.registerListener(event, "runtime.onInstalled");
    await Promise.resolve();
    expect(worker.send).toHaveBeenCalledExactlyOnceWith("opensteer-crx:event:runtime.onInstalled", {
      reason: "update",
      previousVersion: "1",
    });
    router.dispose();
  });

  it("detaches worker IPC handlers on unload and router disposal", () => {
    const { session, raw, extension } = extensionFixture([]);
    const router = new ExtensionRouter(session);
    const { worker, handlers, ipc } = workerFor(session);
    raw.serviceWorkers.getWorkerFromVersionID.mockReturnValue(
      worker as unknown as Electron.ServiceWorkerMain,
    );
    const start = () =>
      raw.serviceWorkers.emit("running-status-changed", {
        runningStatus: "starting",
        versionId: 12,
      });
    start();
    expect(handlers.has(EXTENSION_CALL_CHANNEL)).toBe(true);
    expect(ipc.listenerCount(EXTENSION_LISTEN_CHANNEL)).toBe(1);
    raw.extensions.removeExtension(extension.id);
    expect(handlers.size).toBe(0);
    expect(ipc.eventNames()).toEqual([]);
    raw.extensions._add(extension);
    start();
    expect(handlers.size).toBe(1);
    router.dispose();
    expect(handlers.size).toBe(0);
    expect(ipc.eventNames()).toEqual([]);
    expect(raw.extensions.eventNames()).toEqual([]);
    expect(raw.serviceWorkers.eventNames()).toEqual([]);
  });

  it("waits for a registering worker to run before delivering a committed install", async () => {
    const { session, raw, extension } = extensionFixture([]);
    const router = new ExtensionRouter(session);
    const { event, worker } = workerFor(session);
    raw.serviceWorkers.getWorkerFromVersionID.mockReturnValue(
      worker as unknown as Electron.ServiceWorkerMain,
    );
    raw.serviceWorkers.startWorkerForScope.mockRejectedValue(
      new Error("A starting worker is already being registered."),
    );
    const status = (runningStatus: string) =>
      raw.serviceWorkers.emit("running-status-changed", {
        runningStatus,
        versionId: worker.versionId,
      });
    status("starting");
    router.sendToExtension(extension.id, "runtime.onInstalled", { reason: "install" });
    router.registerListener(event, "runtime.onInstalled");
    await Promise.resolve();
    expect(worker.send).not.toHaveBeenCalled();
    expect(raw.serviceWorkers.startWorkerForScope).not.toHaveBeenCalled();
    status("running");
    await Promise.resolve();
    expect(worker.send).toHaveBeenCalledExactlyOnceWith("opensteer-crx:event:runtime.onInstalled", {
      reason: "install",
    });
    router.dispose();
  });

  it("expires worker startup without a terminal status and delivers a later event", async () => {
    vi.useFakeTimers();
    const { session, raw, extension } = extensionFixture([]);
    const router = new ExtensionRouter(session);
    try {
      const { event, worker, handlers } = workerFor(session);
      const next = workerFor(session, 13);
      raw.serviceWorkers.getWorkerFromVersionID.mockReturnValue(event.serviceWorker);
      raw.serviceWorkers.emit("running-status-changed", {
        runningStatus: "starting",
        versionId: 12,
      });
      router.registerListener(event, "runtime.event");
      router.sendToExtension(extension.id, "runtime.event", "stalled");

      await vi.advanceTimersByTimeAsync(10_000);
      expect(handlers.size).toBe(1);
      expect(worker.send).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      raw.serviceWorkers.getWorkerFromVersionID.mockReturnValue(next.event.serviceWorker);
      raw.serviceWorkers.startWorkerForScope.mockImplementation(async () => {
        for (const runningStatus of ["starting", "running"]) {
          raw.serviceWorkers.emit("running-status-changed", { runningStatus, versionId: 13 });
        }
        return next.worker;
      });
      router.sendToExtension(extension.id, "runtime.event", "restarted");
      await vi.advanceTimersByTimeAsync(0);
      expect(next.worker.send).toHaveBeenCalledExactlyOnceWith(
        "opensteer-crx:event:runtime.event",
        "restarted",
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      router.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps worker IPC handlers attached when running arrives after the startup timeout", async () => {
    vi.useFakeTimers();
    const { session, raw, extension } = extensionFixture([]);
    const router = new ExtensionRouter(session);
    router.handle("tabs.query", () => [{ id: 1 }]);
    try {
      const { event, worker, handlers } = workerFor(session);
      raw.serviceWorkers.getWorkerFromVersionID.mockReturnValue(event.serviceWorker);
      raw.serviceWorkers.emit("running-status-changed", {
        runningStatus: "starting",
        versionId: 12,
      });
      router.sendToExtension(extension.id, "runtime.onInstalled", { reason: "install" });
      router.registerListener(event, "runtime.onInstalled");

      await vi.advanceTimersByTimeAsync(10_000);
      expect(handlers.size).toBe(1);
      expect(worker.send).not.toHaveBeenCalled();

      // Slow worker still invokes adapter APIs and later reaches running.
      const call = handlers.get("opensteer-crx:call");
      expect(call).toBeDefined();
      await expect(call!({}, "tabs.query")).resolves.toEqual([{ id: 1 }]);

      raw.serviceWorkers.emit("running-status-changed", {
        runningStatus: "running",
        versionId: 12,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.send).toHaveBeenCalledExactlyOnceWith(
        "opensteer-crx:event:runtime.onInstalled",
        { reason: "install" },
      );

      raw.serviceWorkers.emit("running-status-changed", {
        runningStatus: "stopped",
        versionId: 12,
      });
      expect(handlers.size).toBe(0);
    } finally {
      router.dispose();
      vi.useRealTimers();
    }
  });

  it("retains a pending install after a rejected start and delivers it when the same or restarted worker runs", async () => {
    const { session, raw, extension } = extensionFixture([]);
    const router = new ExtensionRouter(session);
    const { event, worker, handlers } = workerFor(session);
    router.registerListener(event, "runtime.onInstalled");
    raw.serviceWorkers.getWorkerFromVersionID.mockReturnValue(event.serviceWorker);
    raw.serviceWorkers.startWorkerForScope.mockImplementationOnce(async () => {
      raw.serviceWorkers.emit("running-status-changed", {
        runningStatus: "starting",
        versionId: 12,
      });
      throw new Error("Worker still registering.");
    });
    router.sendToExtension(extension.id, "runtime.onInstalled", { reason: "install" });
    await Promise.resolve();
    await Promise.resolve();
    expect(handlers.size).toBe(1);
    expect(worker.send).not.toHaveBeenCalled();

    raw.serviceWorkers.emit("running-status-changed", { runningStatus: "running", versionId: 12 });
    await vi.waitFor(() =>
      expect(worker.send).toHaveBeenCalledExactlyOnceWith(
        "opensteer-crx:event:runtime.onInstalled",
        { reason: "install" },
      ),
    );
    router.registerListener(event, "runtime.onInstalled");
    await Promise.resolve();
    expect(worker.send).toHaveBeenCalledOnce();
    router.dispose();
  });

  it("uses the managed profile window ID for a popup anchored to a separate native window", async () => {
    const { session, raw, extension } = extensionFixture([]);
    raw.extensions._add({
      ...extension,
      manifest: { ...extension.manifest, action: { default_popup: "popup.html" } },
    });
    const contexts = new ExtensionContexts();
    const router = new ExtensionRouter(session);
    const sharedWindow = new FakeBaseWindow() as unknown as Electron.BaseWindow;
    const hostWindow = new FakeBaseWindow() as unknown as Electron.BaseWindow;
    const apis = new ChromeExtensionApis({
      session,
      router,
      contexts,
      sharedWindow,
      openTab: vi.fn(),
      createExtensionWindow: vi.fn(),
      closeExtensionWindow: vi.fn(),
      onActionChanged: vi.fn(),
      isClosed: () => false,
      canAccessCookies: () => true,
    });
    const tab = createFakeWebContents(44, "https://example.test/", "Tab", session);
    apis.addTab(
      { contents: tab, open: vi.fn(), close: vi.fn(), presentedWindow: () => hostWindow },
      sharedWindow,
    );
    apis.activateAction({
      extensionId: extension.id,
      tabContents: tab,
      hostWindow,
      eventType: "click",
      anchorRect: { x: 0, y: 0, width: 30, height: 30 },
    });
    const popup = FakeBaseWindow.all.at(-1) as FakeBrowserWindow;
    expect(popup.useContentSize).toBe(true);
    const resize = (width: number) =>
      popup.webContents.emit("preferred-size-changed", {} as Electron.Event, {
        width,
        height: 100,
      });
    resize(300);
    // Simulate a rounded native readback at a fractional scale.
    vi.spyOn(popup, "getBounds").mockReturnValue({ x: 0, y: 35, width: 301, height: 101 });
    resize(300);
    expect(popup.setContentBounds).toHaveBeenCalledExactlyOnceWith({
      x: 0,
      y: 35,
      width: 300,
      height: 100,
    });
    resize(320);
    expect(popup.setContentBounds).toHaveBeenLastCalledWith({
      x: 0,
      y: 35,
      width: 320,
      height: 100,
    });
    expect(popup.show).toHaveBeenCalledOnce();
    const event = frameEvent(origin, popup.webContents);
    const hosted = (await router.dispatchCall(event, "runtime.getContexts", [])) as {
      contextType: string;
      windowId: number;
    }[];
    expect(hosted).toMatchObject([{ contextType: "POPUP", windowId: sharedWindow.id }]);
    await expect(
      router.dispatchCall(event, "windows.get", [hosted[0]?.windowId]),
    ).resolves.toMatchObject({
      id: sharedWindow.id,
    });
    await expect(router.dispatchCall(event, "windows.getCurrent", [])).resolves.toMatchObject({
      id: sharedWindow.id,
    });
    apis.dispose();
    contexts.dispose();
    router.dispose();
  });

  it("lists only owned live popup/tab documents with stable per-document IDs", async () => {
    const { session } = extensionFixture([]);
    const contexts = new ExtensionContexts();
    const router = new ExtensionRouter(session);
    const apis = new ChromeExtensionApis({
      session,
      router,
      contexts,
      sharedWindow: new FakeBaseWindow() as unknown as Electron.BaseWindow,
      openTab: vi.fn(),
      createExtensionWindow: vi.fn(),
      closeExtensionWindow: vi.fn(),
      onActionChanged: vi.fn(),
      isClosed: () => false,
      canAccessCookies: () => true,
    });
    const url = `${origin}/popup.html`;
    const tab = createFakeWebContents(40, url, "Tab", session);
    let tabUrl = url;
    tab.getURL = () => tabUrl;
    const popup = createFakeWebContents(41, url, "Popup", session);
    const anotherExtension = createFakeWebContents(
      42,
      `chrome-extension://${extMinimalId}/tab.html`,
      "Other",
      session,
    );
    const offscreen = createFakeWebContents(43, `${origin}/offscreen.html`, "Offscreen", session);
    contexts.trackView(tab, "TAB", 100);
    contexts.trackView(popup, "POPUP", 100);
    contexts.trackView(anotherExtension, "TAB", 100);
    contexts.trackOffscreen(offscreen, extPrivilegedId);
    const event = frameEvent(origin, popup);
    const initial = (await router.dispatchCall(event, "runtime.getContexts", [
      extMinimalId,
    ])) as Array<Record<string, string>>;
    expect(initial).toMatchObject([
      {
        contextType: "TAB",
        tabId: 40,
        windowId: 100,
        frameId: 0,
        incognito: false,
        documentOrigin: origin,
        documentUrl: url,
      },
      {
        contextType: "POPUP",
        tabId: -1,
        windowId: 100,
        frameId: 0,
        incognito: false,
        documentOrigin: origin,
        documentUrl: url,
      },
    ]);
    expect(initial[0]?.contextId).not.toBe(initial[1]?.contextId);
    tabUrl = `${url}#same-document`;
    tab.emit("did-navigate-in-page", {}, tabUrl, true, 1, 1);
    expect(contexts.getHostedContexts(extPrivilegedId)[0]).toMatchObject({
      contextId: initial[0]?.contextId,
      documentId: initial[0]?.documentId,
      documentUrl: tabUrl,
    });
    tab.emit("did-frame-navigate", {}, tabUrl, 200, "OK", true, 1, 1);
    expect(contexts.getHostedContexts(extPrivilegedId)[0]?.documentId).not.toBe(
      initial[0]?.documentId,
    );
    tabUrl = "https://example.test/";
    popup.emit("destroyed");
    expect(contexts.getHostedContexts(extPrivilegedId)).toEqual([]);
    apis.dispose();
    contexts.dispose();
    router.dispose();
    expect(tab.listenerCount("did-frame-navigate")).toBe(0);
    expect(contexts.offscreenOwner(offscreen)).toBeUndefined();
  });

  it("confines native offscreen hosts in the owning session and refuses all their adapter IPC", async () => {
    const { session, raw, extension } = extensionFixture(["offscreen"]);
    const contexts = new ExtensionContexts();
    const offscreen = new OffscreenDocuments(session, contexts);
    const router = new ExtensionRouter(session, offscreen.allowsBridgeAccess);
    function create(id: number, targetSession = session, type = "remote", url = "about:blank") {
      let destroyed = false;
      const contents = Object.assign(createFakeWebContents(id, url, "Native", targetSession), {
        getType: () => type,
        isDestroyed: () => destroyed,
        setWindowOpenHandler: vi.fn(),
        close: vi.fn(() => {
          contents.emit("destroyed");
          destroyed = true;
        }),
      });
      return contents;
    }
    const native = create(70);
    const foreign = create(71, createFakeSession().session);
    const tab = create(72, session, "browserView");
    const popup = create(73, session, "window");
    const remoteAppView = create(74);
    const webStore = create(75, session, "window", "https://chromewebstore.google.com/");
    contexts.trackView(remoteAppView, "TAB", 100);
    for (const contents of [native, foreign, tab, popup, remoteAppView, webStore]) {
      appEvents.emit("web-contents-created", {}, contents);
      contents.emit("did-start-navigation", { url: `${origin}/offscreen.html`, isMainFrame: true });
    }
    expect(contexts.offscreenOwner(native)).toBe(extension.id);
    expect(native.setWindowOpenHandler.mock.calls[0]?.[0]({ url: `${origin}/own` })).toEqual({
      action: "deny",
    });
    for (const contents of [foreign, tab, popup, remoteAppView, webStore]) {
      expect(contexts.offscreenOwner(contents)).toBeUndefined();
      expect(contents.setWindowOpenHandler).not.toHaveBeenCalled();
    }
    for (const name of ["will-navigate", "will-frame-navigate", "will-redirect"]) {
      const deniedUrls = [
        "https://example.test/",
        "about:blank",
        "data:text/html,test",
        `chrome-extension://${extMinimalId}/page`,
        `${origin}.test/other`,
      ];
      for (const url of deniedUrls) {
        const event = { url, isMainFrame: name === "will-navigate", preventDefault: vi.fn() };
        native.emit(name, event);
        expect(event.preventDefault).toHaveBeenCalledOnce();
      }
      const allowed = { url: `${origin}/page`, isMainFrame: false, preventDefault: vi.fn() };
      native.emit(name, allowed);
      expect(allowed.preventDefault).not.toHaveBeenCalled();
    }
    router.handle("runtime.getContexts", () => []);
    const privileged = vi.fn();
    router.handle("tabs.query", privileged);
    router.handle("runtime.openOptionsPage", privileged);
    const event = frameEvent(origin, native);
    await expect(router.dispatchCall(event, "tabs.query", [])).rejects.toThrow(/Unauthorized/u);
    await expect(router.dispatchCall(event, "runtime.openOptionsPage", [])).rejects.toThrow(
      /Unauthorized/u,
    );
    await expect(router.dispatchCall(event, "runtime.getContexts", [])).rejects.toThrow(
      /Unauthorized/u,
    );
    router.registerListener(event, "tabs.onUpdated");
    router.registerListener(event, "runtime.getContexts");
    router.sendToExtension(extension.id, "tabs.onUpdated", {});
    router.sendToExtension(extension.id, "runtime.getContexts", {});
    expect(native.send).not.toHaveBeenCalled();
    expect(privileged).not.toHaveBeenCalled();

    raw.extensions.removeExtension(extension.id);
    expect(native.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
    expect(contexts.offscreenOwner(native)).toBeUndefined();
    raw.extensions._add(extension);
    const next = create(76, session, "remote", `${origin}/offscreen.html`);
    appEvents.emit("web-contents-created", {}, next);
    offscreen.dispose();
    expect(next.close).toHaveBeenCalledOnce();
    expect(contexts.offscreenOwner(next)).toBeUndefined();
    expect(remoteAppView.listenerCount("will-frame-navigate")).toBe(0);
    expect(appEvents.listenerCount("web-contents-created")).toBe(0);
    expect(foreign.close).not.toHaveBeenCalled();
    expect(tab.close).not.toHaveBeenCalled();
    expect(webStore.close).not.toHaveBeenCalled();
    contexts.dispose();
    router.dispose();
  });

  it("preserves up to two sanitized notification actions and detaches replaced and unloaded notifications", async () => {
    FakeNotification.all = [];
    const { session, raw, extension } = extensionFixture(["notifications"]);
    const router = new ExtensionRouter(session);
    const notifications = new ExtensionNotifications(router);
    const wc = createFakeWebContents(81, `${origin}/page`, "Extension", session);
    const event = frameEvent(origin, wc);
    router.registerListener(event, "notifications.onButtonClicked");
    router.registerListener(event, "notifications.onClosed");
    const create = (options: Record<string, unknown>, id = "notice") =>
      router.dispatchCall(event, "notifications.create", [
        id,
        { title: "Title", message: "Body", ...options },
      ]);
    await expect(
      create({ buttons: [{ title: " Open " }, { title: "Dismiss" }, { title: "Ignored" }] }),
    ).resolves.toBe("notice");
    const first = FakeNotification.all.at(-1)!;
    expect(first.options.actions).toEqual([
      { type: "button", text: "Open" },
      { type: "button", text: "Dismiss" },
    ]);
    first.emit("action", {}, 1);
    first.emit("action", {}, 99);
    expect(wc.send).toHaveBeenCalledExactlyOnceWith(
      "opensteer-crx:event:notifications.onButtonClicked",
      "notice",
      1,
    );
    await expect(
      router.dispatchCall(event, "notifications.update", ["notice", { message: "Changed" }]),
    ).resolves.toBe(true);
    const updated = FakeNotification.all.at(-1)!;
    expect(updated.options.actions).toEqual(first.options.actions);
    expect(first.close).toHaveBeenCalledOnce();
    expect(first.eventNames()).toEqual([]);
    first.emit("action", {}, 0);
    await router.dispatchCall(event, "notifications.update", ["notice", { buttons: [] }]);
    const noButtons = FakeNotification.all.at(-1)!;
    expect(noButtons.options.actions).toEqual([]);
    await expect(create({ iconUrl: "../invalid", buttons: [] })).rejects.toThrow(
      /Invalid notification icon/u,
    );
    expect(noButtons.close).not.toHaveBeenCalled();
    await expect(
      create({ buttons: [{ title: false }, { title: "Valid" }] }, "malformed"),
    ).rejects.toThrow(/non-empty title/u);
    await expect(create({ buttons: [{ title: " " }] }, "blank")).rejects.toThrow(
      /non-empty title/u,
    );
    await expect(create({ buttons: "Open" }, "malformed")).rejects.toThrow(/must be an array/u);
    expect(FakeNotification.all.at(-1)).toBe(noButtons);
    await create({}, "dismissed");
    FakeNotification.all.at(-1)!.emit("close");
    expect(wc.send).toHaveBeenLastCalledWith(
      "opensteer-crx:event:notifications.onClosed",
      "dismissed",
      true,
    );

    notifications.removeExtension(extension.id);
    raw.extensions.removeExtension(extension.id);
    expect(noButtons.close).toHaveBeenCalledOnce();
    expect(noButtons.eventNames()).toEqual([]);
    raw.extensions._add(extension);
    await expect(router.dispatchCall(event, "notifications.getAll", [])).resolves.toEqual({});
    await create({});
    const afterReload = FakeNotification.all.at(-1)!;
    notifications.dispose();
    expect(afterReload.close).toHaveBeenCalledOnce();
    expect(afterReload.eventNames()).toEqual([]);
    router.dispose();
  });

  it("refuses notification icons outside the real extension directory and oversized images", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "opensteer-notification-icons-"));
    const { session, raw, extension } = extensionFixture(["notifications"]);
    const folder = path.join(directory, "extension");
    raw.extensions._add({ ...extension, path: folder });
    const router = new ExtensionRouter(session);
    const notifications = new ExtensionNotifications(router);
    const event = frameEvent(
      origin,
      createFakeWebContents(82, `${origin}/page`, "Extension", session),
    );
    const create = (iconUrl: string) =>
      router.dispatchCall(event, "notifications.create", [
        { title: "Title", message: "Body", iconUrl },
      ]);
    try {
      await mkdir(folder);
      await writeFile(path.join(folder, "inside.png"), "fixture");
      await writeFile(path.join(directory, "outside.png"), "fixture");
      await symlink("../outside.png", path.join(folder, "escape.png"));
      await symlink("inside.png", path.join(folder, "inside-link.png"));
      await expect(create("escape.png")).rejects.toThrow(/Invalid notification iconUrl/u);
      await expect(create("inside-link.png")).resolves.toEqual(expect.any(String));
      await writeFile(path.join(folder, "large.png"), Buffer.alloc(1_024 * 1_024 + 1));
      await expect(create("large.png")).rejects.toThrow(/size limit/u);
      decodeDataUrl.mockReturnValueOnce({
        isEmpty: () => false,
        getSize: () => ({ width: 2_049, height: 1 }),
      });
      await expect(create("data:image/png;base64,YQ==")).rejects.toThrow(/dimension limit/u);
    } finally {
      notifications.dispose();
      router.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("removes a notification and its listeners when show throws", async () => {
    const { session } = extensionFixture(["notifications"]);
    const router = new ExtensionRouter(session);
    const notifications = new ExtensionNotifications(router);
    const event = frameEvent(
      origin,
      createFakeWebContents(83, `${origin}/page`, "Extension", session),
    );
    FakeNotification.show.mockImplementationOnce(() => {
      throw new Error("Native show failed.");
    });
    const args = ["failed", { title: "Title", message: "Body" }];
    await expect(router.dispatchCall(event, "notifications.create", args)).rejects.toThrow(
      "Native show failed.",
    );
    expect(FakeNotification.all.at(-1)?.eventNames()).toEqual([]);
    await expect(router.dispatchCall(event, "notifications.getAll", [])).resolves.toEqual({});
    await expect(router.dispatchCall(event, "notifications.create", args)).resolves.toBe("failed");
    notifications.dispose();
    router.dispose();
  });

  it("applies one URL visibility policy to frame queries and events for each extension", async () => {
    const { session, raw } = extensionFixture(["webNavigation"]);
    const otherOrigin = `chrome-extension://${extMinimalId}`;
    raw.extensions._add({
      id: extMinimalId,
      manifest: { permissions: ["webNavigation"] },
    } as Electron.Extension);
    const router = new ExtensionRouter(session);
    const tab = createFakeWebContents(90, "https://user:secret@example.test/path", "Tab", session);
    const navigation = new ExtensionWebNavigation(router, () => tab);
    const detach = navigation.observeTab(tab);
    const main = Object.assign(tab.mainFrame, { parent: null, processId: 9 });
    Reflect.set(main, "top", main);
    const own = {
      top: main,
      parent: main,
      frameTreeNodeId: 22,
      processId: 9,
      url: `${origin}/own`,
    };
    const other = { ...own, frameTreeNodeId: 23, url: `${otherOrigin}/other` };
    const internal = { ...own, frameTreeNodeId: 24, url: "chrome-error://chromewebdata/" };
    Reflect.set(main, "framesInSubtree", [main, own, other, internal]);
    for (const [id, frame] of [main, own, other, internal].entries()) {
      frames.set(`9:${id}`, frame as unknown as Electron.WebFrameMain);
    }
    const first = createFakeWebContents(92, `${origin}/page`, "First", session);
    const second = createFakeWebContents(93, `${otherOrigin}/page`, "Second", session);
    const firstEvent = frameEvent(origin, first);
    const secondEvent = frameEvent(otherOrigin, second);
    for (const [event, visible, hidden] of [
      [firstEvent, own, other],
      [secondEvent, other, own],
    ] as const) {
      const getFrame = (frameId: number) =>
        router.dispatchCall(event, "webNavigation.getFrame", [{ tabId: tab.id, frameId }]);
      await expect(getFrame(visible.frameTreeNodeId)).resolves.toMatchObject({ url: visible.url });
      await expect(getFrame(hidden.frameTreeNodeId)).resolves.toBeNull();
      await expect(getFrame(internal.frameTreeNodeId)).resolves.toBeNull();
      await expect(getFrame(0)).resolves.toMatchObject({ url: "https://example.test/path" });
      await expect(
        router.dispatchCall(event, "webNavigation.getAllFrames", [{ tabId: tab.id }]),
      ).resolves.toMatchObject([{ url: "https://example.test/path" }, { url: visible.url }]);
      for (const name of [
        "onBeforeNavigate",
        "onCommitted",
        "onDOMContentLoaded",
        "onCompleted",
        "onHistoryStateUpdated",
        "onErrorOccurred",
      ]) {
        router.registerListener(event, `webNavigation.${name}`);
      }
    }
    for (const [rid, frame] of [main, own, other, internal].entries()) {
      const isMain = rid === 0;
      tab.emit("did-start-navigation", { frame }, frame.url, false, isMain, 9, rid);
      tab.emit("did-frame-navigate", {}, frame.url, 200, "OK", isMain, 9, rid);
      tab.emit("did-frame-finish-load", {}, isMain, 9, rid);
      tab.emit("did-navigate-in-page", {}, frame.url, isMain, 9, rid);
      tab.emit("did-fail-load", {}, -2, "ERR_FAILED", frame.url, isMain, 9, rid);
    }
    tab.emit("did-start-navigation", { frame: main }, main.url, false, true, 9, 0);
    tab.emit("dom-ready");
    for (const [observer, visible, hidden] of [
      [first, own, other],
      [second, other, own],
    ] as const) {
      const urls = observer.send.mock.calls.map(([, details]) => details.url);
      expect(urls).toContain(visible.url);
      expect(urls).toContain("https://example.test/path");
      expect(urls).not.toContain(hidden.url);
      expect(urls).not.toContain(internal.url);
      expect(urls).not.toContain(main.url);
    }
    detach();
    frames.clear();
    router.dispose();
  });

  it("reports provisional and committed navigation failures once with permission and frame metadata", async () => {
    const { session, raw } = extensionFixture(["webNavigation"]);
    raw.extensions._add({ id: extMinimalId, manifest: {} } as Electron.Extension);
    const router = new ExtensionRouter(session);
    const tab = createFakeWebContents(91, "https://example.test/", "Tab", session);
    const navigation = new ExtensionWebNavigation(router, (id) => (id === tab.id ? tab : null));
    const detach = navigation.observeTab(tab);
    const allowed = createFakeWebContents(92, `${origin}/page`, "Allowed", session);
    const denied = createFakeWebContents(
      93,
      `chrome-extension://${extMinimalId}/page`,
      "Denied",
      session,
    );
    const event = frameEvent(origin, allowed);
    for (const name of ["onErrorOccurred", "onCompleted", "onCommitted", "onDOMContentLoaded"]) {
      router.registerListener(event, `webNavigation.${name}`);
    }
    router.registerListener(
      frameEvent(`chrome-extension://${extMinimalId}`, denied),
      "webNavigation.onErrorOccurred",
    );
    const main = Object.assign(tab.mainFrame, {
      parent: null,
      frameTreeNodeId: 19,
      processId: 9,
    });
    Reflect.set(main, "top", main);
    const child = { top: main, parent: main, frameTreeNodeId: 22, url: main.url, processId: 9 };
    frames.set("9:10", main as unknown as Electron.WebFrameMain);
    frames.set("9:7", child as unknown as Electron.WebFrameMain);
    const url = "https://example.test/failed";
    tab.emit("did-fail-provisional-load", {}, -105, "ERR_NAME_NOT_RESOLVED", url, false, 9, 7);
    await Promise.resolve();
    tab.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", url, false, 9, 7);
    tab.emit("did-frame-navigate", {}, url, 0, "", false, 9, 7);
    tab.emit("did-frame-finish-load", {}, false, 9, 7);
    expect(allowed.send).toHaveBeenCalledExactlyOnceWith(
      "opensteer-crx:event:webNavigation.onErrorOccurred",
      {
        tabId: tab.id,
        url,
        frameId: 22,
        parentFrameId: 0,
        processId: 9,
        timeStamp: expect.any(Number),
        error: "net::ERR_NAME_NOT_RESOLVED",
        frameType: "sub_frame",
        documentLifecycle: "active",
      },
    );
    tab.emit("did-fail-load", {}, -2, "", url, true);
    tab.emit("did-frame-navigate", {}, url, 0, "", true, 9, 10);
    tab.emit("dom-ready");
    tab.emit("did-frame-finish-load", {}, true, 9, 10);
    expect(allowed.send).toHaveBeenLastCalledWith(
      "opensteer-crx:event:webNavigation.onErrorOccurred",
      expect.objectContaining({
        frameId: 0,
        parentFrameId: -1,
        processId: -1,
        error: "net::ERR_FAILED",
        frameType: "outermost_frame",
      }),
    );
    tab.emit("did-fail-provisional-load", {}, -3, "ERR_ABORTED", url, true, 9, 10);
    expect(allowed.send).toHaveBeenCalledTimes(3);
    expect(denied.send).not.toHaveBeenCalled();
    tab.emit("did-start-navigation", { frame: main }, main.url, false, true, 9, 10);
    tab.emit("did-frame-finish-load", {}, true, 9, 10);
    expect(allowed.send).toHaveBeenLastCalledWith(
      "opensteer-crx:event:webNavigation.onCompleted",
      expect.objectContaining({ url: main.url, frameId: 0 }),
    );
    detach();
    expect(tab.eventNames()).toEqual([]);
    frames.clear();
    router.dispose();
  });
});
