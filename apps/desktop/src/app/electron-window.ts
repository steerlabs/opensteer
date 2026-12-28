import { DesktopAppLinkSchema, resolveDesktopAppBranding } from "@opensteer/protocol/desktop";
import { isAppNavigation, isAppOriginUrl } from "@opensteer/shared/appFrame";
import { configureDesktopPermissions } from "./media-permissions.js";
import type { DesktopDownloads } from "../downloads/desktop-downloads.js";
import {
  app,
  BaseWindow,
  BrowserWindow,
  WebContentsView,
  systemPreferences,
  type BaseWindowConstructorOptions,
  type Event,
  type OnBeforeRequestListenerDetails,
  type Session,
  type WebContents,
  type WebFrameMain,
  type WebPreferences,
} from "electron";
import path from "node:path";
import { desktopAppEntryUrl } from "./app-protocol.js";
import type { DesktopConfiguration } from "../config.js";
import type { DesktopWindowFactory } from "./desktop-main-process.js";
import { DesktopAppOriginPolicy } from "./navigation-policy.js";
import { configureDesktopWindowContextMenu } from "./window-context-menu.js";
import { desktopBridgeChannels } from "../bridge/desktop-bridge-channels.js";
import type { DesktopUsbDeviceAccess } from "./usb-device-access.js";

const desktopTitleBarHeight = 52;

type DesktopWindowChromeOptions = Pick<
  BaseWindowConstructorOptions,
  "titleBarOverlay" | "titleBarStyle" | "trafficLightPosition"
>;

export function desktopWindowChromeOptions(platform: NodeJS.Platform): DesktopWindowChromeOptions {
  if (platform === "darwin") {
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 16, y: 18 },
    };
  }

  return {
    titleBarOverlay: {
      color: "#00000000",
      height: desktopTitleBarHeight,
      symbolColor: "#f5f4f2",
    },
    titleBarStyle: "hidden",
  };
}

export function desktopQuitShortcut(
  input: Pick<Electron.Input, "alt" | "control" | "key" | "meta" | "shift" | "type">,
  platform: NodeJS.Platform,
): boolean {
  const modifier =
    platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
  return (
    input.type === "keyDown" &&
    !input.alt &&
    !input.shift &&
    modifier &&
    input.key.toLowerCase() === "q"
  );
}

export function configureDesktopSession(
  session: Session,
  policy: DesktopAppOriginPolicy,
  usbDevices: Pick<DesktopUsbDeviceAccess, "permitsRequest"> | null,
  downloads: Pick<DesktopDownloads, "accept">,
  attachedHost?: () => Promise<import("./navigation-policy.js").AttachedHost | null>,
  admitsHomeUi?: (origin: string) => boolean,
  /**
   * Called with the request's origin when this policy refuses a request no window made: main-process
   * code, or a library it loads, used the window's session (`net.fetch`, a session-less
   * `net.request`). Such a request always fails here, and its caller only sees
   * `net::ERR_BLOCKED_BY_CLIENT`; main-process traffic belongs on its own session.
   */
  onWindowlessRefusal?: (origin: string) => void,
): void {
  configureDesktopPermissions(
    session,
    usbDevices,
    () =>
      process.platform === "darwin"
        ? systemPreferences.askForMediaAccess("microphone")
        : Promise.resolve(true),
    admitsHomeUi,
  );
  for (const preload of session.getPreloadScripts()) session.unregisterPreloadScript(preload.id);
  downloads.accept(session);
  session.webRequest.onBeforeRequest(
    {
      urls: ["<all_urls>"],
    },
    (details: OnBeforeRequestListenerDetails, callback) => {
      const source = details.initiatorOrigin ?? details.frame?.url ?? "";
      const decide = () => {
        const cancel = !policy.allowsNetworkRequest(details.url, {
          url: details.frame?.url ?? "",
          resourceType: details.resourceType,
          windowId: details.webContentsId,
          ...(details.initiatorOrigin === undefined
            ? {}
            : { initiatorOrigin: details.initiatorOrigin }),
        });
        if (cancel && details.webContentsId === undefined)
          onWindowlessRefusal?.(URL.parse(details.url)?.origin ?? "null");
        callback({ cancel });
      };
      // Resolving the attachment can wait on the route; the app's own files must not.
      if (!attachedHost || !(isAppOriginUrl(details.url) || isAppOriginUrl(source))) {
        decide();
        return;
      }
      void attachedHost().then(
        (host) => {
          policy.setAttachedHost(host);
          decide();
        },
        () => callback({ cancel: true }),
      );
    },
  );
}

export function desktopWebPreferences(
  config: Pick<DesktopConfiguration, "mode">,
  bridgeToken: string,
  preloadPath: string,
): WebPreferences {
  return {
    allowRunningInsecureContent: false,
    additionalArguments: [`--opensteer-desktop-bridge-token=${bridgeToken}`],
    contextIsolation: true,
    devTools: config.mode !== "production",
    navigateOnDragDrop: false,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    preload: path.resolve(preloadPath),
    safeDialogs: true,
    sandbox: true,
    webSecurity: true,
    webviewTag: false,
  };
}

export function configureDesktopWindowNavigation(
  webContents: WebContents,
  policy: DesktopAppOriginPolicy,
  openPanel?: PanelHandler,
): void {
  const pendingFrames = new WeakMap<WebFrameMain, string>();
  const windowId = webContents.id;
  webContents.on("destroyed", () => policy.clearBrowserOrigins(windowId));
  // Where each frame's navigation started. Only remembered here: whether that is an app of the
  // attached Host is decided when a redirect arrives, never now. The policy learns the attached
  // Host from the navigation's own first request, which comes after this event, so a decision
  // taken here on a first open would cancel a networked Home's entry redirect.
  webContents.on("did-start-navigation", (event) => {
    if (event.isMainFrame) {
      if (!event.isSameDocument) policy.clearBrowserOrigins(windowId);
      return;
    }
    if (!event.frame) return;
    pendingFrames.set(event.frame, policy.browserEntry(windowId, event.url) ?? event.url);
  });
  const guardNavigation = (event: Event, url: string) => {
    if (!policy.allowsNavigation(url)) event.preventDefault();
  };
  // A page leaving an app goes back to the window's own page, which opens it where every app
  // link opens, and only for a person's press; main never opens it in the system on its own.
  const leaveApp = (url: string, source: string) => {
    const link = DesktopAppLinkSchema.safeParse({ url, source });
    if (link.success && !webContents.isDestroyed())
      webContents.send(desktopBridgeChannels.appLink, link.data);
  };
  webContents.setWindowOpenHandler((details) => {
    const panel = openPanel?.(webContents, details);
    if (panel) return panel;
    const { url } = details;
    // App responses suppress referrers; a clicked link's focused frame identifies its source.
    const source = webContents.focusedFrame?.url;
    if (source && policy.isPublishedApp(source)) leaveApp(url, source);
    return { action: "deny" };
  });
  webContents.on("will-frame-navigate", (event) => {
    const source = event.frame?.url;
    if (source && policy.isPublishedApp(source) && !isAppNavigation(event.url, source)) {
      event.preventDefault();
      leaveApp(event.url, source);
    }
  });
  webContents.on("will-attach-webview", (event) => event.preventDefault());
  webContents.on("will-navigate", guardNavigation);
  webContents.on("will-redirect", (event) => {
    if (event.isMainFrame) {
      guardNavigation(event, event.url);
      return;
    }
    const entry = event.frame && pendingFrames.get(event.frame);
    if (entry && policy.browserRedirect(windowId, entry, event.url)) return;
    // A frame an app embeds is that app's business; the network policy still applies to it.
    if (event.frame?.parent && policy.isPublishedApp(event.frame.parent.url)) return;
    const source =
      event.frame &&
      (policy.isPublishedApp(event.frame.url) ? event.frame.url : pendingFrames.get(event.frame));
    if (
      !source ||
      !policy.isPublishedApp(source) ||
      !isAppNavigation(event.url, source) ||
      !policy.allowsNavigation(event.url, source)
    ) {
      event.preventDefault();
      if (source && policy.isPublishedApp(source)) leaveApp(event.url, source);
    }
  });
}

type PanelHandler = (
  sender: WebContents,
  details: Electron.HandlerDetails,
) => Electron.WindowOpenHandlerResponse | undefined;

export class ElectronWindowFactory implements DesktopWindowFactory {
  readonly #openPanel: PanelHandler | undefined;
  readonly #windows = new WeakSet<BaseWindow>();
  readonly owns = (window: BaseWindow): window is ElectronAppWindow => this.#windows.has(window);
  readonly #config: DesktopConfiguration;
  readonly #policy: DesktopAppOriginPolicy;
  readonly #bridgeToken: string;
  readonly #preloadPath: string;
  readonly #quit: () => void;
  readonly #onCreated: (window: ElectronAppWindow) => void;
  readonly #log: DesktopWindowLog;
  readonly #entry: {
    readonly url: () => Promise<string>;
    readonly failed: (url: string, error: unknown) => string | null;
  } | null;

  constructor(
    config: DesktopConfiguration,
    options: {
      readonly bridgeToken: string;
      readonly preloadPath: string;
      readonly quit: () => void;
      readonly onCreated?: (window: ElectronAppWindow) => void;
      readonly openPanel?: PanelHandler;
      readonly log?: DesktopWindowLog;
      readonly policy?: DesktopAppOriginPolicy;
      /**
       * Where a new window opens (default: Opensteer's own UI), and where it
       * opens instead when that page could not load (null when superseded).
       */
      readonly entry?: {
        readonly url: () => Promise<string>;
        readonly failed: (url: string, error: unknown) => string | null;
      };
    },
  ) {
    this.#config = config;
    this.#policy = options.policy ?? new DesktopAppOriginPolicy();
    this.#bridgeToken = options.bridgeToken;
    this.#preloadPath = options.preloadPath;
    this.#quit = options.quit;
    this.#onCreated = options.onCreated ?? (() => undefined);
    this.#openPanel = options.openPanel;
    this.#log = options.log ?? (() => undefined);
    this.#entry = options.entry ?? null;
  }

  create(
    onClosed: () => void,
    options: { readonly show: boolean },
  ): { readonly window: ElectronAppWindow; readonly loaded: Promise<void> } {
    const started = performance.now();
    const window = createElectronAppWindow(
      {
        backgroundColor: "#080808",
        height: 820,
        minHeight: 560,
        minWidth: 760,
        show: false,
        title: resolveDesktopAppBranding(app.getVersion()).displayName,
        ...desktopWindowChromeOptions(process.platform),
        width: 1_360,
      },
      desktopWebPreferences(this.#config, this.#bridgeToken, this.#preloadPath),
    );
    this.#windows.add(window);
    this.#onCreated(window);
    configureDesktopWindowNavigation(window.webContents, this.#policy, this.#openPanel);
    configureDesktopWindowContextMenu(window.webContents, () => window);
    window.webContents.on("preload-error", (_event, preloadPath, error) => {
      this.#log("desktop.preload.error", { error: error.message, preloadPath });
    });
    window.webContents.on("render-process-gone", (_event, { exitCode, reason }) => {
      this.#log("desktop.renderer.gone", { exitCode, reason });
    });
    window.webContents.on("before-input-event", (event, input) => {
      if (!desktopQuitShortcut(input, process.platform)) return;
      event.preventDefault();
      this.#quit();
    });
    const reportLoad = (phase: "committed" | "dom-ready" | "finished" | "failed") => {
      this.#log("desktop.window.load", {
        phase,
        elapsedMs: Math.round(performance.now() - started),
      });
    };
    // Only the launch load is timed: the page reloads itself later.
    const committed = () => reportLoad("committed");
    const domReady = () => reportLoad("dom-ready");
    window.webContents.once("did-navigate", committed);
    window.webContents.once("dom-ready", domReady);
    const settle = (phase: "finished" | "failed") => {
      window.webContents.off("did-navigate", committed);
      window.webContents.off("dom-ready", domReady);
      reportLoad(phase);
    };
    // Closing destroys the renderer window so its Chromium process and GPU
    // surfaces are reclaimed when backgrounded. Main-process notification
    // streams keep alerts arriving until the person reopens the window.
    window.once("closed", onClosed);
    if (options.show) window.show();
    const entry = this.#entry;
    const open = async () => {
      const url = entry ? await entry.url() : desktopAppEntryUrl;
      // Closed while its entry was being read: nothing is left to load.
      if (entry && window.isDestroyed()) return;
      try {
        await window.webContents.loadURL(url);
      } catch (error) {
        // The Home's own UI that cannot load gives way to Opensteer's own, never a blank window;
        // a load superseded by a newer switch returns null and leaves the newer load alone.
        if (!entry || url === desktopAppEntryUrl || window.isDestroyed()) throw error;
        const fallback = entry.failed(url, error);
        if (fallback === null) return;
        this.#log("desktop.window.entry-failed", { url });
        await window.webContents.loadURL(fallback);
      }
    };
    const loaded = open().then(
      () => settle("finished"),
      (error: unknown) => {
        settle("failed");
        if (window.isDestroyed()) return;
        window.destroy();
        throw new Error("The desktop window could not load its bundled application.", {
          cause: error,
        });
      },
    );
    return { window, loaded };
  }
}

type DesktopWindowLog = (
  event: string,
  fields: Readonly<Record<string, string | number | boolean>>,
) => void;

/** Explicit siblings let the application cover a live page when an overlay opens. */
export interface ElectronAppWindow extends BaseWindow {
  readonly appView: WebContentsView;
  readonly webContents: WebContents;
}
const appWindows = new WeakMap<WebContents, BaseWindow>();

export function createElectronAppWindow(
  options: BaseWindowConstructorOptions & { readonly backgroundColor: string },
  webPreferences: WebPreferences,
): ElectronAppWindow {
  const window = new BaseWindow(options);
  // On macOS the window colour is a layer outside Chromium, whose compositor
  // treats this opaque window's frame as opaque and redraws damaged regions
  // without clearing them. Painting the ground in the compositor makes that
  // true; otherwise translucent app pixels over transparent ones stack a coat
  // per redraw whenever Core Animation delegation is off.
  window.contentView.setBackgroundColor(options.backgroundColor);
  const appView = new WebContentsView({ webPreferences });
  const shell = Object.assign(window, { appView, webContents: appView.webContents });
  appWindows.set(shell.webContents, window);
  appView.setBackgroundColor("#00000000");
  window.contentView.addChildView(appView);
  const resize = () => {
    const { width, height } = window.getContentBounds();
    appView.setBounds({ x: 0, y: 0, width, height });
  };
  resize();
  window.on("resize", resize);
  const notifyFullScreen = (fullScreen: boolean) => {
    if (!shell.webContents.isDestroyed()) {
      shell.webContents.send(desktopBridgeChannels.windowFullScreenChanged, fullScreen);
    }
  };
  window.on("enter-full-screen", () => notifyFullScreen(true));
  window.on("leave-full-screen", () => notifyFullScreen(false));
  window.once("closed", () => {
    appWindows.delete(shell.webContents);
    if (!shell.webContents.isDestroyed()) shell.webContents.close({ waitForBeforeUnload: false });
  });
  return shell;
}

export function desktopWindowForContents(contents: WebContents): BaseWindow | null {
  return appWindows.get(contents) ?? BrowserWindow.fromWebContents(contents);
}

export function isDesktopWindowFullScreen(window: BaseWindow | null): boolean {
  return window !== null && !window.isDestroyed() && window.isFullScreen();
}
