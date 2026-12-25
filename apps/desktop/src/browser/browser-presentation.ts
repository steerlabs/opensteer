import type { BrowserNavigationError, BrowserTabHistory } from "@opensteer/core";
import { BrowserPresentationUnavailable } from "../bridge/browser-presentation-result.js";
import {
  BaseWindow,
  clipboard,
  Menu,
  MenuItem,
  powerMonitor,
  screen,
  type Input,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";
import {
  pageViewport,
  type NativePresentationSource,
  type PresentedSurface,
} from "@opensteer/browser-runtime-core";
import {
  browserTabPreviewLimits,
  browserViewerCloseCodes,
  type BrowserSessionId,
  type BrowserSurfaceId,
} from "@opensteer/protocol/browser";
import {
  DesktopBrowserLocalProfilesSchema,
  DesktopBrowserPresentationIdSchema,
  type DesktopBrowserAutofillInput,
  type DesktopBrowserExtensionActivation,
  type DesktopBrowserExtensionRemoval,
  type DesktopBrowserExtensions,
  type DesktopBrowserFindInput,
  type DesktopBrowserGlassInput,
  type DesktopBrowserLocalCommand,
  type DesktopBrowserLocalProfiles,
  type DesktopLocalPageOpen,
  type DeploymentAccessSnapshot,
  type DesktopBrowserOverlayInput,
  type DesktopBrowserOverlaySource,
  type DesktopBrowserPresentInput,
  type DesktopBrowserPresentResult,
  type DesktopBrowserPresentationEnd,
  type DesktopBrowserPresentationEvent,
  type DesktopBrowserPresentationId,
  type DesktopBrowserPresentationTarget,
  type DesktopBrowserPresentationUpdateInput,
  type DesktopBrowserPresentationUpdateResult,
  type DesktopForwardedKey,
  type DesktopGlassScene,
  type DesktopWindowRect,
} from "@opensteer/protocol/desktop";
import { desktopQuitShortcut, type ElectronAppWindow } from "../app/electron-window.js";
import {
  desktopBrowserAppFocusShortcut,
  desktopBrowserAppShortcut,
  sendWorkspaceTabCommand,
  workspaceTabCommand,
} from "../app/application-menu.js";
import type {
  DesktopBrowserSocketObservation,
  DesktopHostTransport,
} from "../connections/host-transport.js";
import { desktopBridgeChannels } from "../bridge/desktop-bridge-channels.js";
import {
  electronPagePresentation,
  type ElectronPagePresentation,
  type NativePlacement,
} from "./electron-browser-launcher.js";
import type { DesktopPageSource, LocalDesktopPage } from "./local-desktop-page.js";
import { PageGlass } from "./page-glass.js";
import { ProfileExtensions } from "./profile-extensions.js";
import { PageAutofill } from "./page-autofill.js";
import { AutofillKeys, AutofillSceneState } from "./autofill-state.js";

interface LocalComputer {
  readonly deploymentId: string;
  runnerId(): Promise<string | null>;
  onRunnerIdChanged?(listener: () => void): () => void;
}

interface ViewerConnections {
  sockets: Set<string>;
  /** True once the transport has reported control presentation state for this session. */
  observed: boolean;
  revoked: boolean;
  /** Latest selected control-socket presentation surface per live connectionId. */
  surfaces: Map<string, string | null>;
}
interface PageSlot {
  readonly surface: PresentedSurface;
  readonly native: ElectronPagePresentation;
  /** When this slot was made: how long a switch to it has been pending (diagnostics). */
  readonly createdAt: number;
  revision: number;
  findRequestId: number | null;
  dispose(): void;
  placement: NativePlacement | null;
  sizeHolder: string | null;
  stage: DesktopWindowRect;
  following: Promise<void> | null;
  disposed: boolean;
  recovering: boolean;
  ignoreMenuShortcuts: boolean | null;
  lastNavigation: Omit<
    Extract<DesktopBrowserPresentationEvent, { type: "navigation" }>,
    "type" | "history"
  > | null;
  lastHistory: BrowserTabHistory | undefined;
}
interface Presentation {
  readonly id: DesktopBrowserPresentationId;
  readonly owner: Owner;
  readonly sessionId: BrowserSessionId;
  readonly source: NativePresentationSource;
  rect: DesktopWindowRect;
  revision: number;
  page: PageSlot | null;
  /** Incoming page mounted while awaiting its first placement/attachment; never paint-gated. */
  switching: PageSlot | null;
  scene: DesktopGlassScene | null;
  readonly autofill: AutofillSceneState;
}
interface Owner {
  generation: number;
  readonly background: Map<
    string,
    {
      sessionId: BrowserSessionId;
      page: WeakRef<PresentedSurface["page"]>;
      unsubscribe?: () => void;
    }
  >;
  readonly window: ElectronAppWindow;
  readonly contents: WebContents;
  /** Held overlays: when each was acquired and, if the UI named it, which piece holds it. */
  readonly overlays: Map<string, { readonly acquiredAt: number; source: string | null }>;
  /** Diagnostics: since when the app layer has stood above a page, and whether that was logged. */
  layer: {
    readonly since: number;
    timer: ReturnType<typeof setTimeout> | null;
    logged: boolean;
  } | null;
  glass: PageGlass | null;
  autofill: PageAutofill | null;
  current: Presentation | null;
  restore: { presentation: Presentation; revision: number } | null;
  pageHadFocus: boolean;
  hardReload: boolean;
  screenLocked: boolean;
  disposeListeners: () => void;
}

type PresentationLog = (
  event: string,
  fields: Readonly<Record<string, string | number | boolean>>,
) => void;
interface PointerDiagnostic {
  lostAt: number;
  lostSuppressed: number;
  /** A leave with the cursor still over the page, waiting to see whether the page gets it back. */
  lostCheck: ReturnType<typeof setTimeout> | null;
  withheldSince: number | null;
  withheldLast: number;
  withheldAt: number;
  withheldSuppressed: number;
}
/** One diagnostic line per page per this long; the lines between are counted, not written. */
const pointerDiagnosticIntervalMs = 15_000;
/** A page told the pointer left, with the cursor still over it, is logged if no input follows for this long. */
const pointerLostSettleMs = 1_000;
/** A switch withholds a page's input for a moment; only a run this long is worth a line. */
const withheldInputMinimumMs = 2_000;
/** Withheld events further apart than this start a new run. */
const withheldInputGapMs = 3_000;
/** How long the app layer may stand above a page before that is logged. */
const appLayerHeldLogMs = 30_000;

/** Local enrollment owns presentation. Connections only attribute input and viewport holders. */
export class DesktopBrowserPresentationManager {
  readonly #sources = new Set<NativePresentationSource>();
  readonly #owners = new Map<number, Owner>();
  readonly #passkeyListeners = new Set<() => void>();
  readonly #presentations = new Map<DesktopBrowserPresentationId, Presentation>();
  readonly #viewers = new Map<number, Map<BrowserSessionId, ViewerConnections>>();
  readonly #transport: Pick<
    DesktopHostTransport,
    | "observeBrowserSockets"
    | "closeSocketsForOwner"
    | "passkeyConsumerToken"
    | "viewerConsumerToken"
  > &
    Partial<Pick<DesktopHostTransport, "observeBrowserControl">>;
  readonly #glassPreload: string;
  readonly #autofillPreload: string;
  readonly #onError: (error: unknown) => void;
  readonly #log: PresentationLog | undefined;
  /** Per page: when pointer diagnostics last logged, and the current run of withheld input. */
  readonly #pointerDiagnostics = new WeakMap<PageSlot, PointerDiagnostic>();
  readonly #quit: () => void;
  readonly #unsubscribe: () => void;
  readonly #unsubscribeControl: () => void;
  #unsubscribeAccess?: () => void;
  #deployment: string | null | undefined;
  #selected: string | null = null;
  #accessGeneration = 0;
  #localProfilesSeq = 0;
  readonly #computers = new Map<DesktopPageSource, LocalComputer>();
  readonly #local = new Map<
    BrowserSessionId,
    { owner: Owner; source: DesktopPageSource; local: LocalDesktopPage }
  >();
  readonly #sessionDeployments = new Map<BrowserSessionId, string>();

  observeAccess(access: {
    snapshot(): DeploymentAccessSnapshot;
    subscribe(listener: (snapshot: DeploymentAccessSnapshot) => void): () => void;
  }): void {
    this.#unsubscribeAccess?.();
    const changed = (snapshot: DeploymentAccessSnapshot) => {
      const selected = snapshot.deployments.find(
        (entry) => entry.id === snapshot.selectedDeploymentId,
      );
      const next =
        selected &&
        selected.status !== "needs-sign-in" &&
        !selected.mainComputerSignedOut &&
        selected.status !== "authorizing" &&
        selected.status !== "needs-remote-access" &&
        (selected.source !== "account" ||
          (snapshot.account.status === "signed-in" && snapshot.account.subject))
          ? JSON.stringify([
              selected.id,
              selected.source,
              selected.source === "account" ? snapshot.account.issuer : null,
              selected.source === "account" ? snapshot.account.subject : null,
            ])
          : null;
      this.#selected = next && selected ? selected.id : null;
      if (this.#deployment === next) return;
      this.#accessGeneration++;
      for (const source of this.#computers.keys()) source.retireLocalGuest?.();
      this.#discardLocal();
      this.#deployment = next;
      for (const presentation of this.#presentations.values())
        this.#end(presentation, "access-ended");
      this.#viewers.clear();
      for (const owner of this.#owners.values()) this.#clearBackground(owner);
      this.#refreshLocalProfiles();
    };
    changed(access.snapshot());
    this.#unsubscribeAccess = access.subscribe(changed);
  }

  constructor(options: {
    transport: Pick<
      DesktopHostTransport,
      | "observeBrowserSockets"
      | "closeSocketsForOwner"
      | "passkeyConsumerToken"
      | "viewerConsumerToken"
    > &
      Partial<Pick<DesktopHostTransport, "observeBrowserControl">>;
    glassPreload: string;
    autofillPreload: string;
    onError: (error: unknown) => void;
    /** Diagnostic events (desktop.log): why a native page stopped receiving the pointer. */
    log?: PresentationLog;
    quit: () => void;
  }) {
    this.#transport = options.transport;
    this.#glassPreload = options.glassPreload;
    this.#autofillPreload = options.autofillPreload;
    this.#onError = options.onError;
    this.#log = options.log;
    this.#quit = options.quit;
    this.#unsubscribe = options.transport.observeBrowserSockets((event) => this.#socket(event));
    this.#unsubscribeControl =
      options.transport.observeBrowserControl?.((event) => {
        if (event.type !== "presentation") return;
        const viewers = this.#viewers.get(event.ownerId)?.get(event.sessionId);
        if (!viewers) return;
        viewers.observed = true;
        if (event.selected === false) viewers.surfaces.delete(event.connectionId);
        else viewers.surfaces.set(event.connectionId, event.surfaceId);
        this.#syncSizeHolders(viewers);
        const owner = this.#owners.get(event.ownerId);
        const current = owner?.current;
        if (!owner || !current || this.#attached(current) !== event.sessionId || !current.page)
          return;
        if (this.#handoffPending(current, current.page)) {
          this.#dismissAutofill(current);
          if (current.page.native.view.webContents.isFocused() && !owner.contents.isDestroyed())
            owner.contents.focus();
        }
        this.#glass(owner);
        this.#passkeyChanged();
      }) ?? (() => undefined);
  }

  registerSource(source: DesktopPageSource, computer?: LocalComputer): () => void {
    if (computer) this.#computers.set(source, computer);
    this.#sources.add(source);
    const unsubscribeProfiles = source.onLocalProfilesChanged?.(() => this.#refreshLocalProfiles());
    const unsubscribeRunner = computer?.onRunnerIdChanged?.(() => this.#refreshLocalProfiles());
    this.#passkeyChanged();
    if (computer) this.#refreshLocalProfiles();
    return () => {
      unsubscribeProfiles?.();
      unsubscribeRunner?.();
      this.#computers.delete(source);
      this.#discardLocal(undefined, source);
      this.#sources.delete(source);
      this.#pruneSessionDeployments();
      this.#passkeyChanged();
      if (computer) this.#refreshLocalProfiles();
      for (const presentation of this.#presentations.values())
        if (presentation.source === source) this.#end(presentation, "runtime-stopped");
    };
  }

  async localProfiles(): Promise<DesktopBrowserLocalProfiles> {
    return this.#readLocalProfiles();
  }

  async #readLocalProfiles(): Promise<DesktopBrowserLocalProfiles> {
    const empty: DesktopBrowserLocalProfiles = {
      deploymentId: null,
      runnerId: null,
      profileIds: [],
    };
    const deploymentId = this.#selected;
    if (!this.#deployment || !deploymentId) return empty;
    const candidates = [...this.#computers].filter(
      ([, computer]) => computer.deploymentId === deploymentId,
    );
    const [source, computer] = candidates[0] ?? [];
    if (candidates.length !== 1 || !source?.openLocalPage || !computer) return empty;
    const [runnerId, profileIds] = await Promise.all([
      computer.runnerId().catch(() => null),
      source.readyLocalProfileIds?.().catch(() => []) ?? Promise.resolve([]),
    ]);
    if (!runnerId || this.#selected !== deploymentId || this.#computers.get(source) !== computer)
      return empty;
    const parsed = DesktopBrowserLocalProfilesSchema.safeParse({
      deploymentId,
      runnerId,
      profileIds: [...new Set(profileIds)].sort(),
    });
    return parsed.success ? parsed.data : empty;
  }

  #refreshLocalProfiles(): void {
    const seq = ++this.#localProfilesSeq;
    void this.#readLocalProfiles().then((snapshot) => {
      if (seq !== this.#localProfilesSeq) return;
      for (const owner of this.#owners.values())
        this.#emit(owner, { type: "local-profiles", ...snapshot });
    });
  }

  #clearBackground(owner: Owner): void {
    for (const entry of owner.background.values()) entry.unsubscribe?.();
    owner.background.clear();
  }

  #pruneSessionDeployments(): void {
    for (const sessionId of this.#sessionDeployments.keys()) {
      if (this.#local.has(sessionId)) continue;
      let stillKnown = false;
      for (const source of this.#sources) {
        if (source.hasSession(sessionId)) {
          stillKnown = true;
          break;
        }
      }
      if (!stillKnown) {
        this.#sessionDeployments.delete(sessionId);
        for (const [ownerId, sessions] of this.#viewers) {
          sessions.delete(sessionId);
          if (!sessions.size) this.#viewers.delete(ownerId);
        }
      }
    }
  }

  #discardLocal(owner?: Owner, source?: DesktopPageSource) {
    for (const entry of this.#local.values()) {
      if ((owner && entry.owner !== owner) || (source && entry.source !== source)) continue;
      void entry.local.page.close().catch(this.#onError);
    }
  }

  async openLocalPage(sender: WebContents, input: DesktopLocalPageOpen) {
    const owner = this.#owner(sender);
    const generation = this.#accessGeneration;
    const renderer = owner.generation;
    const hasProfile = input.profileId !== null;
    const candidates = [...this.#computers].filter(
      ([, computer]) => computer.deploymentId === input.deploymentId,
    );
    const [source, computer] = candidates[0] ?? [];
    if (
      candidates.length !== 1 ||
      !source?.openLocalPage ||
      !computer ||
      !this.#deployment ||
      this.#selected !== input.deploymentId ||
      (await computer.runnerId()) !== input.runnerId
    ) {
      this.#log?.("desktop.browser.local-page-open-failed", { reason: "not-admitted", hasProfile });
      throw new BrowserPresentationUnavailable("not-admitted");
    }
    const current = () =>
      this.#accessGeneration === generation &&
      this.#selected === input.deploymentId &&
      this.#computers.get(source) === computer &&
      this.#owners.get(sender.id) === owner &&
      owner.generation === renderer &&
      !sender.isDestroyed() &&
      !owner.window.isDestroyed();
    if (!current()) {
      this.#log?.("desktop.browser.local-page-open-failed", { reason: "not-current", hasProfile });
      throw new BrowserPresentationUnavailable("not-admitted");
    }
    let local: LocalDesktopPage;
    try {
      local = await source.openLocalPage(input, current);
    } catch (error) {
      const errorReason =
        typeof error === "object" && error !== null && "reason" in error
          ? (error as { reason?: unknown }).reason
          : undefined;
      const reason =
        errorReason === "local-profile.storage-invalid"
          ? "inventory-failed"
          : error instanceof Error &&
              error.message === "This profile is not available on this computer."
            ? "profile-unavailable"
            : error instanceof Error && error.message === "This profile has been deleted."
              ? "profile-deleted"
              : "open-failed";
      this.#log?.("desktop.browser.local-page-open-failed", { reason, hasProfile });
      throw error;
    }
    if (!current() || local.page.isClosed()) {
      this.#log?.("desktop.browser.local-page-open-failed", {
        reason: "closed-during-open",
        hasProfile,
      });
      await local.page.close();
      throw new BrowserPresentationUnavailable("not-admitted");
    }
    this.#trackLocal(owner, source, local, this.#deployment, current);
    return { revision: 0, sessionId: local.sessionId };
  }

  #trackLocal(
    owner: Owner,
    source: DesktopPageSource,
    local: LocalDesktopPage,
    deployment: string,
    current: () => boolean,
    openerTabId?: BrowserSurfaceId,
  ) {
    const { sessionId, tabId, page } = local;
    local.onPopup = (child) => {
      if (!current() || child.page.isClosed()) {
        void child.page.close().catch(this.#onError);
        return;
      }
      this.#trackLocal(owner, source, child, deployment, current, tabId);
    };
    this.#local.set(sessionId, { owner, local, source });
    this.#sources.add(local);
    this.#sessionDeployments.set(sessionId, deployment);
    let lastEmitted: {
      url: string;
      title: string;
      loading: boolean;
      pendingUrl: string | null;
      navigationError: BrowserNavigationError | null;
    } | null = null;
    let lastHistory: BrowserTabHistory | undefined;
    const publish = (event?: { readonly type: string }) => {
      if (!current() || page.isClosed() || !page.nativeSurface) return;
      if (event && (event.type === "dialogOpening" || event.type === "dialogClosed")) return;
      const state = page.nativeSurface.currentDocument();
      const url = (state.navigationError?.failedUrl ?? state.url).slice(0, 16_384);
      const title = state.title.slice(0, 1_024);
      const includeHistory = !event || event.type !== "loadingChanged";
      const history = includeHistory ? page.nativeSurface.history() : undefined;
      const historyChanged = includeHistory && !sameTabHistory(history, lastHistory);
      // Skip redundant IPC emissions (including intermediate progress ticks when
      // nothing else changed — active progress updates flow directly via `navigation`).
      if (
        lastEmitted &&
        !historyChanged &&
        lastEmitted.url === url &&
        lastEmitted.title === title &&
        lastEmitted.loading === state.loading &&
        lastEmitted.pendingUrl === state.pendingUrl &&
        sameNavigationError(lastEmitted.navigationError, state.navigationError)
      ) {
        return;
      }
      lastEmitted = {
        url,
        title,
        loading: state.loading,
        pendingUrl: state.pendingUrl,
        navigationError: state.navigationError,
      };
      if (historyChanged) lastHistory = history;
      this.#emit(owner, {
        type: "local-tab",
        ...(openerTabId && !event
          ? { openerTabId, background: page.openedInBackground ?? false }
          : {}),
        sessionId,
        tabId,
        url,
        title,
        loading: state.loading,
        pendingUrl: state.pendingUrl,
        navigationError: state.navigationError,
        ...(historyChanged ? { history: history ?? null } : {}),
      });
    };
    const unsubscribe = page.nativeSurface?.onEvent((event) => publish(event));
    page.onClose(() => {
      unsubscribe?.();
      this.#sources.delete(local);
      this.#local.delete(sessionId);
      this.#sessionDeployments.delete(sessionId);
      const viewers = this.#viewers.get(owner.contents.id);
      viewers?.delete(sessionId);
      if (!viewers?.size) this.#viewers.delete(owner.contents.id);
      if (current()) this.#emit(owner, { type: "local-tab-ended", tabId, sessionId });
    });
    publish();
  }

  attachWindow(window: ElectronAppWindow): void {
    const contents = window.webContents;
    const owner: Owner = {
      generation: 0,
      background: new Map(),
      window,
      contents,
      overlays: new Map(),
      layer: null,
      current: null,
      restore: null,
      pageHadFocus: false,
      hardReload: false,
      screenLocked:
        (process.platform === "darwin" || process.platform === "win32") &&
        typeof powerMonitor.getSystemIdleState === "function" &&
        powerMonitor.getSystemIdleState(1) === "locked",
      glass: null,
      autofill: null,
      disposeListeners: () => undefined,
    };
    this.#owners.set(contents.id, owner);
    const releasePresentations = () => {
      owner.hardReload = false;
      this.#navigationMenu();
      for (const presentation of this.#presentations.values())
        if (presentation.owner === owner) this.#end(presentation, "renderer-gone");
      owner.overlays.clear();
      owner.restore = null;
    };
    const gone = () => {
      owner.generation++;
      this.#clearBackground(owner);
      this.#discardLocal(owner);
      releasePresentations();
      this.#transport.closeSocketsForOwner(contents.id);
    };
    contents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) gone();
    });
    contents.on("render-process-gone", gone);
    contents.once("destroyed", gone);
    window.once("closed", () => {
      // Tear down native overlays/presentations bound to the closed BaseWindow
      // immediately, but leave Host WebSocket teardown for `contents`
      // `"destroyed"` so `webContents.close()` does not deliver synthetic
      // socket-close events to a closing renderer while it is tearing down.
      owner.disposeListeners();
      if (owner.layer?.timer) clearTimeout(owner.layer.timer);
      owner.layer = null;
      this.#clearBackground(owner);
      releasePresentations();
      if (contents.isDestroyed()) this.#transport.closeSocketsForOwner(contents.id);
      owner.glass?.close();
      owner.autofill?.close();
      this.#owners.delete(contents.id);
      this.#viewers.delete(contents.id);
    });
    const focus = (focused: boolean) => {
      if (focused) owner.screenLocked = false;
      if (!focused && owner.current) this.#dismissAutofill(owner.current);
      this.#navigationMenu();
      this.#emit(owner, { type: "window-focus", focused });
      for (const presentation of this.#presentations.values())
        if (presentation.owner === owner) this.#stage(presentation);
    };
    window.on("focus", () => focus(true));
    window.on("blur", () => focus(false));
    const windowEvents: NodeJS.EventEmitter = window;
    for (const event of [
      "hide",
      "minimize",
      "close",
      "enter-full-screen",
      "leave-full-screen",
    ] as const)
      windowEvents.on(event, () => {
        if (owner.current) this.#dismissAutofill(owner.current);
      });
    contents.on("zoom-changed", () => {
      if (owner.current) this.#stage(owner.current);
    });
    // Closing the window only hides it; the tab shown there keeps rendering for
    // a phone's Watch and an agent until the window comes back. Locking the
    // screen also releases stage-follow and parks native views into `#restingHost`
    // so a connecting device with a wider/taller viewport gets full uncropped pixels.
    const park = () => {
      for (const presentation of this.#presentations.values())
        if (presentation.owner === owner) this.#stage(presentation);
    };
    const onLockScreen = () => {
      owner.screenLocked = true;
      for (const presentation of this.#presentations.values())
        if (presentation.owner === owner) this.#stage(presentation);
    };
    const onUnlockScreen = () => {
      owner.screenLocked = false;
      for (const presentation of this.#presentations.values())
        if (presentation.owner === owner) this.#stage(presentation);
    };
    powerMonitor.on("lock-screen", onLockScreen);
    powerMonitor.on("unlock-screen", onUnlockScreen);
    for (const event of ["hide", "minimize", "show", "restore"] as const)
      windowEvents.on(event, park);
    let listenersDisposed = false;
    owner.disposeListeners = () => {
      if (listenersDisposed) return;
      listenersDisposed = true;
      powerMonitor.off("lock-screen", onLockScreen);
      powerMonitor.off("unlock-screen", onUnlockScreen);
    };
  }

  isLocal(sessionId: BrowserSessionId): boolean {
    const deployment = this.#sessionDeployments.get(sessionId);
    return (
      this.#deployment !== null &&
      (!deployment || this.#deployment === deployment) &&
      [...this.#sources].some((source) => {
        const computer = this.#computers.get(source);
        return (
          (!computer || computer.deploymentId === this.#selected) && source.hasSession(sessionId)
        );
      })
    );
  }

  #attached(presentation: Presentation) {
    return this.#local.get(presentation.sessionId)?.local.attachedSession ?? presentation.sessionId;
  }

  #activeViewers(presentation: Presentation) {
    const sessionId = this.#attached(presentation);
    return this.#viewers.get(presentation.owner.contents.id)?.get(sessionId);
  }

  /** A native request belongs to this exact visible page slot, not its retained viewer socket. */
  passkeyBinding(
    ownerId: number,
    sessionId: BrowserSessionId,
    surfaceId: string,
  ): object | "streamed" | null {
    if (!this.isLocal(sessionId)) return "streamed";
    const owner = this.#owners.get(ownerId);
    const presentation = owner?.current;
    const page = presentation?.page;
    if (
      !owner ||
      !presentation ||
      !page ||
      !this.#valid(presentation) ||
      this.#attached(presentation) !== sessionId ||
      page.surface.surfaceId !== surfaceId ||
      page.disposed ||
      !page.placement ||
      page.revision !== presentation.revision ||
      presentation.rect.width <= 0 ||
      presentation.rect.height <= 0 ||
      this.#handoffPending(presentation, page) ||
      [...this.#presentations.values()].some(
        (candidate) =>
          candidate.owner === owner && (candidate !== presentation || candidate.switching !== null),
      )
    )
      return null;
    return page;
  }
  observePasskeyPresentation(listener: () => void): () => void {
    this.#passkeyListeners.add(listener);
    return () => {
      this.#passkeyListeners.delete(listener);
    };
  }
  #passkeyChanged(): void {
    for (const listener of this.#passkeyListeners) listener();
  }

  async present(
    sender: WebContents,
    input: DesktopBrowserPresentInput,
  ): Promise<DesktopBrowserPresentResult> {
    const owner = this.#owner(sender);
    const local = this.#local.get(input.sessionId);
    if (local && (local.owner !== owner || local.local.tabId !== input.surfaceId))
      throw new BrowserPresentationUnavailable("not-admitted");
    const existing = owner.current;
    if (
      existing &&
      existing.sessionId === input.sessionId &&
      existing.page?.surface.surfaceId === input.surfaceId &&
      !existing.switching &&
      this.#valid(existing)
    ) {
      existing.rect = input.rect;
      this.#stage(existing);
      return { presentationId: existing.id, revision: existing.revision };
    }
    if (owner.current) {
      this.#dismissAutofill(owner.current);
      owner.current.scene = null;
    }
    for (const candidate of this.#presentations.values())
      if (candidate.owner === owner && candidate !== owner.current)
        this.#end(candidate, "released");
    const source = [...this.#sources].find((candidate) => candidate.hasSession(input.sessionId));
    if (!source) throw new BrowserPresentationUnavailable("not-local");
    const viewers = this.#viewers.get(sender.id)?.get(input.sessionId);
    if (!this.isLocal(input.sessionId) || viewers?.revoked)
      throw new BrowserPresentationUnavailable("not-admitted");
    if (this.#deployment) this.#sessionDeployments.set(input.sessionId, this.#deployment);
    const presentation: Presentation = {
      id: DesktopBrowserPresentationIdSchema.parse(globalThis.crypto.randomUUID()),
      owner,
      source,
      sessionId: input.sessionId,
      rect: input.rect,
      revision: 0,
      page: null,
      switching: null,
      scene: null,
      autofill: new AutofillSceneState(),
    };
    this.#presentations.set(presentation.id, presentation);
    this.#passkeyChanged();
    try {
      this.#swap(presentation, input.surfaceId);
    } catch (error) {
      this.#end(presentation, "page-closed");
      throw error;
    }
    return { presentationId: presentation.id, revision: presentation.revision };
  }

  async update(
    sender: WebContents,
    input: DesktopBrowserPresentationUpdateInput,
  ): Promise<DesktopBrowserPresentationUpdateResult> {
    if ("localPage" in input) {
      const command = input.localPage;
      if (command.type === "open") return this.openLocalPage(sender, command);
      const entry = this.#local.get(command.sessionId);
      if (
        entry &&
        entry.owner === this.#owner(sender) &&
        entry.local.tabId === command.tabId &&
        this.isLocal(command.sessionId)
      ) {
        const page = entry.local.page;
        if (command.type === "capturePreview") {
          if (
            entry.local.profileId === null ||
            entry.local.attachedSession !== undefined ||
            entry.local.borrowed ||
            !page.capturePreview
          )
            return { revision: 0, preview: null };
          const captured = await page
            .capturePreview({
              expectedUrl: command.url,
              signal: AbortSignal.timeout(browserTabPreviewLimits.captureMs),
            })
            .catch(() => null);
          if (!captured || entry.local.attachedSession !== undefined || entry.local.borrowed)
            return { revision: 0, preview: null };
          return {
            revision: 0,
            preview: {
              base64: Buffer.from(captured.bytes).toString("base64"),
              width: captured.width,
              height: captured.height,
              url: captured.url,
            },
          };
        }
        if (command.type === "discard") {
          await page.close();
          return { revision: 0, closed: true };
        }
        return { revision: 0, closed: (await page.requestHumanClose?.()) ?? false };
      }
      if (command.type === "capturePreview") return { revision: 0, preview: null };
      // A tab-strip close can target a previously shown Host-created native
      // page after its placement was released. Never close a replacement page.
      const owner = this.#owner(sender);
      const held = owner.background.get(command.tabId);
      const page = held?.page.deref();
      if (
        command.type === "requestClose" &&
        held?.sessionId === command.sessionId &&
        page &&
        !page.isClosed() &&
        this.isLocal(command.sessionId) &&
        !this.#viewers.get(sender.id)?.get(command.sessionId)?.revoked &&
        ![...this.#presentations.values()].some(
          (slot) => slot.owner !== owner && slot.page?.surface.page === page,
        )
      )
        return { revision: 0, closed: (await page.requestHumanClose?.()) ?? false };
      throw new BrowserPresentationUnavailable("page-unavailable");
    }
    const presentation = this.#owned(sender, input.presentationId);
    if (!presentation) throw new BrowserPresentationUnavailable("renderer-gone");
    if (input.local) {
      const { revision, surfaceId, command } = input.local;
      const page = presentation.page;
      if (
        !page ||
        presentation.switching ||
        presentation.owner.current !== presentation ||
        page.revision !== revision ||
        page.surface.surfaceId !== surfaceId ||
        input.rect ||
        input.surfaceId ||
        !presentation.source.hasSession(presentation.sessionId)
      )
        throw new BrowserPresentationUnavailable("page-unavailable");
      if (command.type === "tab.requestClose") {
        const closed = await page.surface.page.requestHumanClose?.();
        return { revision, closed: closed ?? false };
      }
      await this.#command(presentation, page, command);
      return { revision };
    }
    if (input.rect) presentation.rect = input.rect;
    if (
      input.surfaceId &&
      input.surfaceId !== (presentation.switching ?? presentation.page)?.surface.surfaceId
    ) {
      this.#dismissAutofill(presentation);
      presentation.revision += 1;
      this.#passkeyChanged();
      presentation.scene = null;
      if (presentation.page?.surface.surfaceId === input.surfaceId) {
        if (presentation.switching) this.#disposePage(presentation, presentation.switching);
        presentation.switching = null;
        presentation.page.revision = presentation.revision;
        presentation.page.findRequestId = null;
        this.#stage(presentation);
        this.#order(presentation.owner);
        return { revision: presentation.revision };
      }
      const requestedRevision = presentation.revision;
      try {
        this.#swap(presentation, input.surfaceId);
      } catch (error) {
        if (presentation.revision !== requestedRevision) return { revision: presentation.revision };
        this.#end(presentation, "page-closed");
        throw error;
      }
    } else this.#stage(presentation);
    return { revision: presentation.revision };
  }

  release(sender: WebContents, target: DesktopBrowserPresentationTarget): void {
    const presentation = this.#owned(sender, target.presentationId);
    if (presentation) this.#end(presentation, "released");
  }

  personPresent(sender: WebContents): boolean {
    const owner = this.#owner(sender);
    return (
      !owner.window.isDestroyed() &&
      !owner.window.isMinimized() &&
      powerMonitor.getSystemIdleState(60) === "active"
    );
  }

  windowFocused(sender: WebContents): boolean {
    const owner = this.#owner(sender);
    return !owner.window.isDestroyed() && owner.window.isFocused();
  }

  acquireOverlay(sender: WebContents, input: DesktopBrowserOverlayInput): void {
    const owner = this.#owner(sender);
    if (owner.overlays.has(input.overlayId)) return;
    if (!owner.overlays.size) {
      owner.restore = owner.current
        ? { presentation: owner.current, revision: owner.current.revision }
        : null;
      owner.pageHadFocus = owner.current?.page?.native.view.webContents.isFocused() ?? false;
    }
    if (owner.current) this.#dismissAutofill(owner.current);
    owner.overlays.set(input.overlayId, { acquiredAt: Date.now(), source: null });
    if (!owner.current?.page) return;
    this.#order(owner);
    if (owner.window.isFocused()) owner.contents.focus();
  }

  /** Diagnostics only: names the UI piece holding an overlay this window acquired. */
  describeOverlay(sender: WebContents, input: DesktopBrowserOverlaySource): void {
    const overlay = this.#owner(sender).overlays.get(input.overlayId);
    if (overlay) overlay.source = input.source;
  }

  releaseOverlay(sender: WebContents, input: DesktopBrowserOverlayInput): void {
    const owner = this.#owner(sender);
    if (!owner.overlays.delete(input.overlayId) || owner.overlays.size) return;
    this.#order(owner);
    if (
      owner.pageHadFocus &&
      owner.restore?.presentation === owner.current &&
      owner.restore?.revision === owner.current?.revision &&
      owner.current &&
      this.#valid(owner.current) &&
      owner.window.isFocused()
    )
      owner.current.page?.native.view.webContents.focus();
    owner.restore = null;
  }

  find(sender: WebContents, input: DesktopBrowserFindInput): void {
    const page = this.#target(sender, input)?.page;
    if (page)
      page.findRequestId = page.native.view.webContents.findInPage(input.query, {
        forward: input.forward,
        // Electron 44 forwards this option to Chromium as `new_session`.
        findNext: !input.findNext,
      });
  }
  stopFind(sender: WebContents, target: DesktopBrowserPresentationTarget): void {
    const page = this.#target(sender, target)?.page;
    if (!page) return;
    page.findRequestId = null;
    page.native.view.webContents.stopFindInPage("clearSelection");
  }
  async exitFullscreen(
    sender: WebContents,
    target: DesktopBrowserPresentationTarget,
  ): Promise<void> {
    const page = this.#target(sender, target)?.page;
    if (page) await page.native.exitFullscreen();
  }
  setGlass(sender: WebContents, input: DesktopBrowserGlassInput): void {
    const presentation = this.#target(sender, input);
    if (!presentation) return;
    presentation.scene = input.scene;
    this.#glass(presentation.owner);
  }
  setAutofill(sender: WebContents, input: DesktopBrowserAutofillInput): void {
    const presentation = this.#target(sender, input);
    if (
      !presentation ||
      presentation.owner.current !== presentation ||
      presentation.owner.overlays.size ||
      !presentation.owner.window.isFocused()
    )
      return;
    if (!presentation.autofill.set(input.scene)) return;
    this.#autofill(presentation.owner);
  }
  focusPage(sender: WebContents, target: DesktopBrowserPresentationTarget): void {
    const presentation = this.#target(sender, target);
    if (
      presentation &&
      presentation.owner.current === presentation &&
      !presentation.owner.overlays.size &&
      presentation.owner.window.isFocused() &&
      !presentation.page?.placement?.parked
    )
      presentation.page?.native.view.webContents.focus();
  }

  /** The extensions of the presented page's profile; null where the profile keeps none. */
  async extensions(
    sender: WebContents,
    target: DesktopBrowserPresentationTarget,
  ): Promise<DesktopBrowserExtensions | null> {
    const contents = this.#target(sender, target)?.page?.native.view.webContents;
    const extensions =
      contents && !contents.isDestroyed() ? ProfileExtensions.of(contents.session) : null;
    if (!contents || !extensions) return null;
    await extensions.ready();
    return { extensions: extensions.list(contents) };
  }

  async activateExtension(
    sender: WebContents,
    input: DesktopBrowserExtensionActivation,
  ): Promise<void> {
    const initial = this.#target(sender, input);
    const initialContents = initial?.page?.native.view.webContents;
    const extensions =
      initialContents && !initialContents.isDestroyed()
        ? ProfileExtensions.of(initialContents.session)
        : null;
    if (!initial || !initialContents || !extensions) {
      throw new BrowserPresentationUnavailable("page-unavailable");
    }
    await extensions.ready();
    // Revalidate presentation & revision after awaiting readiness so stale clicks cannot act on a new page.
    const current = this.#target(sender, input);
    const contents = current?.page?.native.view.webContents;
    if (
      !current ||
      !contents ||
      contents.isDestroyed() ||
      ProfileExtensions.of(contents.session) !== extensions
    ) {
      throw new BrowserPresentationUnavailable("page-unavailable");
    }
    extensions.activateAction({
      extensionId: input.extensionId,
      tabContents: contents,
      hostWindow: current.owner.window,
      eventType: input.eventType,
      anchorRect: input.anchorRect,
    });
  }

  async removeExtension(sender: WebContents, input: DesktopBrowserExtensionRemoval): Promise<void> {
    const presentation = this.#target(sender, input);
    const contents = presentation?.page?.native.view.webContents;
    const extensions =
      contents && !contents.isDestroyed() ? ProfileExtensions.of(contents.session) : null;
    if (!presentation || !extensions) throw new BrowserPresentationUnavailable("page-unavailable");
    await extensions.confirmUninstall(input.extensionId, presentation.owner.window);
  }

  async openExtensionStore(
    sender: WebContents,
    input: DesktopBrowserPresentationTarget,
  ): Promise<void> {
    const presentation = this.#target(sender, input);
    const contents = presentation?.page?.native.view.webContents;
    const extensions =
      contents && !contents.isDestroyed() ? ProfileExtensions.of(contents.session) : null;
    if (!presentation || !extensions) throw new BrowserPresentationUnavailable("page-unavailable");
    await extensions.ready();
    const current = this.#target(sender, input);
    const currentContents = current?.page?.native.view.webContents;
    if (
      !current ||
      !currentContents ||
      currentContents.isDestroyed() ||
      ProfileExtensions.of(currentContents.session) !== extensions
    ) {
      throw new BrowserPresentationUnavailable("page-unavailable");
    }
    extensions.openWebStore(current.owner.window);
  }

  setNavigationAvailable(sender: WebContents, input: { hardReload: boolean }): void {
    this.#owner(sender).hardReload = input.hardReload;
    this.#navigationMenu();
  }

  #navigationMenu(): void {
    const item = Menu.getApplicationMenu()?.getMenuItemById("browser-hard-reload");
    if (item)
      item.enabled = [...this.#owners.values()].some(
        // A closing window's own cleanup runs this while its window is already destroyed.
        (owner) => owner.hardReload && !owner.window.isDestroyed() && owner.window.isFocused(),
      );
  }

  /** Menu accelerators are page-first: Chromium calls these only after page dispatch. */
  menuKey(key: DesktopForwardedKey): void {
    const owner = [...this.#owners.values()].find(
      (candidate) => !candidate.window.isDestroyed() && candidate.window.isFocused(),
    );
    if (!owner) return;
    const page = owner.current?.page;
    if (page?.native.view.webContents.isFocused() && page.native.inputOutstanding()) return;
    if (key.shift && key.key.toLowerCase() === "r" && !owner.hardReload) return;
    if (key.key === "Escape" && page && !page.native.view.webContents.isFocused()) return;
    if (desktopBrowserAppFocusShortcut(key)) owner.contents.focus();
    this.#emit(owner, { type: "key", key });
  }

  endAll(): void {
    for (const presentation of this.#presentations.values()) this.#end(presentation, "released");
  }
  dispose(): void {
    this.#accessGeneration++;
    this.#discardLocal();
    this.endAll();
    this.#unsubscribe();
    this.#unsubscribeControl();
    this.#unsubscribeAccess?.();
    this.#passkeyListeners.clear();
    for (const owner of this.#owners.values()) {
      owner.disposeListeners();
      this.#clearBackground(owner);
      owner.glass?.close();
      owner.autofill?.close();
    }
    this.#owners.clear();
    this.#viewers.clear();
    this.#sessionDeployments.clear();
    this.#computers.clear();
    this.#sources.clear();
  }

  #connections(ownerId: number, sessionId: BrowserSessionId): ViewerConnections {
    let sessions = this.#viewers.get(ownerId);
    if (!sessions) this.#viewers.set(ownerId, (sessions = new Map()));
    let viewers = sessions.get(sessionId);
    if (!viewers) {
      viewers = { sockets: new Set(), observed: false, revoked: false, surfaces: new Map() };
      sessions.set(sessionId, viewers);
    }
    return viewers;
  }

  #socket(event: DesktopBrowserSocketObservation): void {
    const viewers = this.#connections(event.ownerId, event.sessionId);
    if (event.type === "admitted") {
      viewers.revoked = false;
      viewers.sockets.add(event.connectionId);
    } else {
      const selected = viewers.surfaces.delete(event.connectionId);
      const admitted = viewers.sockets.delete(event.connectionId);
      // A background watcher can outlive the selected socket. Losing the
      // selected transport is not a request to switch away from the page.
      if (!viewers.sockets.size || (selected && !viewers.surfaces.size)) viewers.observed = false;
      // An explicit access revocation is final. Transport loss, the hidden viewer timeout and a
      // login that ended or renewed (1008: the socket comes back with the current one, and a
      // person who signed out ends this through `observeAccess`) leave the window's native hold
      // and page intact.
      if (admitted && (event.code === browserViewerCloseCodes.accessEnded || event.code === 4001)) {
        viewers.revoked = true;
        for (const presentation of this.#presentations.values())
          if (this.#activeViewers(presentation) === viewers) {
            const local = this.#local.get(presentation.sessionId);
            if (local) void local.local.page.close().catch(this.#onError);
            this.#end(presentation, "access-ended");
          }
      }
    }
    this.#syncSizeHolders(viewers);
    const owner = this.#owners.get(event.ownerId);
    if (owner?.current && this.#attached(owner.current) === event.sessionId) {
      this.#glass(owner);
      this.#passkeyChanged();
    }
    this.#forgetIdleViewers(event.ownerId, event.sessionId);
  }

  #forgetIdleViewers(ownerId: number, sessionId: BrowserSessionId): void {
    const sessions = this.#viewers.get(ownerId);
    const viewers = sessions?.get(sessionId);
    if (!sessions || !viewers || viewers.revoked || viewers.sockets.size) return;
    sessions.delete(sessionId);
    if (!sessions.size) this.#viewers.delete(ownerId);
  }

  async #command(presentation: Presentation, page: PageSlot, command: DesktopBrowserLocalCommand) {
    const surface = page.surface.page.nativeSurface;
    switch (command.type) {
      case "zoom.set":
      case "zoom.reset":
        page.native.view.webContents.setZoomFactor(
          command.type === "zoom.reset" ? 1 : command.factor,
        );
        this.#placed(presentation, page);
        this.#navigation(presentation, page, false);
        return;
    }
    if (!surface) throw new BrowserPresentationUnavailable("page-unavailable");
    switch (command.type) {
      case "navigation.go":
        await surface.navigate(command.url);
        break;
      case "navigation.reload":
        await surface.reload(command.ignoreCache);
        break;
      case "navigation.stop":
        await surface.stopLoading();
        break;
      case "navigation.back":
        await surface.goBack();
        break;
      case "navigation.forward":
        await surface.goForward();
        break;
      case "navigation.goToHistory":
        await surface.goToHistory(command.index);
        break;
    }
  }

  #navigation(presentation: Presentation, page: PageSlot, includeHistory = true) {
    const surface = page.surface.page.nativeSurface;
    if (!surface || page.disposed || presentation.page !== page || presentation.switching) return;
    const state = surface.currentDocument();
    const history = includeHistory ? surface.history() : undefined;
    const historyChanged = includeHistory && !sameTabHistory(history, page.lastHistory);
    const failed = state.navigationError;
    const url = (failed?.failedUrl ?? state.url).slice(0, 16_384);
    const contents = page.native.view.webContents;
    const canGoBack = contents.navigationHistory.canGoBack();
    const canGoForward = contents.navigationHistory.canGoForward();
    const zoomFactor = contents.getZoomFactor();
    const previous = page.lastNavigation;
    if (
      previous &&
      !historyChanged &&
      previous.presentationId === presentation.id &&
      previous.revision === page.revision &&
      previous.sessionId === presentation.sessionId &&
      previous.surfaceId === page.surface.surfaceId &&
      previous.url === url &&
      previous.loading === state.loading &&
      previous.pendingUrl === state.pendingUrl &&
      previous.progress === state.progress &&
      previous.canGoBack === canGoBack &&
      previous.canGoForward === canGoForward &&
      previous.zoomFactor === zoomFactor &&
      sameNavigationError(previous.navigationError, failed)
    ) {
      return;
    }
    const base = {
      presentationId: presentation.id,
      revision: page.revision,
      sessionId: presentation.sessionId,
      surfaceId: page.surface.surfaceId,
      url,
      loading: state.loading,
      pendingUrl: state.pendingUrl,
      progress: state.progress,
      navigationError: failed,
      canGoBack,
      canGoForward,
      zoomFactor,
    };
    page.lastNavigation = base;
    if (historyChanged) page.lastHistory = history;
    this.#emit(presentation.owner, {
      type: "navigation",
      ...base,
      ...(historyChanged ? { history: history ?? null } : {}),
    });
  }

  #swap(presentation: Presentation, surfaceId: BrowserSurfaceId): void {
    const fallback = this.#nativeHolder(presentation);
    const surface = presentation.source.presentSurface(presentation.sessionId, surfaceId, fallback);
    if (!surface) throw new BrowserPresentationUnavailable("page-unavailable");
    const native = electronPagePresentation(surface.page);
    if (!native || native.view.webContents.isDestroyed()) {
      surface.release();
      throw new BrowserPresentationUnavailable("page-unavailable");
    }
    for (const candidate of this.#presentations.values()) {
      if (
        candidate.page?.native.view === native.view ||
        (candidate !== presentation && candidate.switching?.native.view === native.view)
      ) {
        surface.release();
        throw new BrowserPresentationUnavailable("page-unavailable");
      }
    }
    if (presentation.switching) {
      this.#disposePage(presentation, presentation.switching);
      presentation.switching = null;
    }
    const owner = presentation.owner;
    const stage = this.#dips(presentation);
    const focused = this.#focused(owner);
    const page: PageSlot = {
      surface,
      native,
      createdAt: Date.now(),
      revision: presentation.revision,
      findRequestId: null,
      placement: null,
      sizeHolder: surface.geometry()?.sizeHolder ?? null,
      stage,
      following: null,
      disposed: false,
      recovering: !!surface.page.nativeSurface?.currentDocument().navigationError,
      ignoreMenuShortcuts: null,
      lastNavigation: null,
      lastHistory: undefined,
      dispose: () => undefined,
    };
    presentation.switching = page;
    const disposeEvents = this.#observePage(presentation, page);
    page.dispose = disposeEvents;
    try {
      // A surface change cleared this presentation's scene; its glass goes now
      // while the outgoing page remains visually on-stage (inert, unfocused)
      // until the incoming page attaches.
      if (owner.current?.page?.native.view.webContents.isFocused() && !owner.contents.isDestroyed())
        owner.contents.focus();
      this.#glass(owner);
      this.#passkeyChanged();
      this.#follow(presentation, page);
      native.mount(
        owner.window,
        stage,
        (placement) => {
          if (
            !this.#valid(presentation) ||
            (presentation.switching !== page && presentation.page !== page)
          )
            return;
          const parentChanged = page.placement?.parked !== placement.parked;
          page.placement = placement;
          if (presentation.switching === page) {
            this.#commitSwitch(presentation, page);
            return;
          }
          if (parentChanged) this.#order(owner);
          if (owner.current === presentation) this.#placed(presentation, page);
        },
        {
          focused,
          hidden: this.#hidden(owner),
          holdsSize: (holder) =>
            holder === fallback || this.#viewerTokens(presentation, page).has(holder),
        },
      );
      // A crashed renderer may never paint or produce a placement. Its recovery
      // UI lives in the app view and can take Reload immediately.
      if (presentation.switching === page && page.recovering)
        this.#commitSwitch(presentation, page);
    } catch (error) {
      if (presentation.switching === page) presentation.switching = null;
      this.#disposePage(presentation, page);
      this.#passkeyChanged();
      throw error;
    }
  }

  #commitSwitch(presentation: Presentation, page: PageSlot): void {
    const owner = presentation.owner;
    const oldPresentation = owner.current;
    const oldPage = presentation.page;
    presentation.switching = null;
    presentation.page = page;
    if (!this.#local.has(presentation.sessionId)) {
      const id = page.surface.surfaceId;
      const held = owner.background.get(id);
      if (held?.page.deref() !== page.surface.page) {
        held?.unsubscribe?.();
        const trackedPage = page.surface.page;
        const onClosed = () => {
          if (owner.background.get(id) === entry) owner.background.delete(id);
        };
        const entry: {
          sessionId: BrowserSessionId;
          page: WeakRef<PresentedSurface["page"]>;
          unsubscribe?: () => void;
        } = {
          sessionId: presentation.sessionId,
          page: new WeakRef(trackedPage),
          unsubscribe: () => trackedPage.offClose?.(onClosed),
        };
        owner.background.set(id, entry);
        trackedPage.onClose?.(onClosed);
      }
    }
    owner.current = presentation;
    if (oldPage && oldPage !== page) this.#disposePage(presentation, oldPage);
    if (oldPresentation && oldPresentation !== presentation) this.#end(oldPresentation, "released");
    if (
      this.#handoffPending(presentation, page) &&
      page.native.view.webContents.isFocused() &&
      !owner.contents.isDestroyed()
    )
      owner.contents.focus();
    this.#passkeyChanged();
    this.#order(owner);
    this.#emit(owner, {
      type: "fullscreen",
      presentationId: presentation.id,
      revision: page.revision,
      active: page.native.isFullscreen(),
    });
    this.#placed(presentation, page);
    this.#navigation(presentation, page);
  }

  #observePage(presentation: Presentation, page: PageSlot): () => void {
    const contents = page.native.view.webContents;
    const ownerSwitching = () =>
      [...this.#presentations.values()].some(
        (candidate) => candidate.owner === presentation.owner && candidate.switching !== null,
      );
    const switchingAway = () =>
      this.#valid(presentation) &&
      presentation.page === page &&
      (ownerSwitching() || this.#handoffPending(presentation, page));
    const current = () =>
      this.#valid(presentation) &&
      presentation.page === page &&
      presentation.switching === null &&
      presentation.owner.current === presentation &&
      !ownerSwitching() &&
      !this.#handoffPending(presentation, page);
    const passkeyInput = page.surface.page.observePasskeyInput?.(() => {
      if (current())
        page.surface.passkeyInput?.(
          this.#soleToken(presentation, page, (...socket) =>
            this.#transport.passkeyConsumerToken(...socket),
          ),
        );
    });
    // Heard before the page acts on the input, so a popup it opens finds it.
    const viewerInput = page.surface.page.observeHumanInput?.(() => {
      if (current()) page.surface.viewerInput?.(this.#viewerHolder(presentation, page));
    });
    const closePage = () => {
      if (presentation.page === page && presentation.switching !== null) {
        presentation.page = null;
        this.#disposePage(presentation, page);
        this.#order(presentation.owner);
        return;
      }
      this.#end(presentation, "page-closed");
    };
    const surfaceEvents = page.surface.onEvent((event) => {
      if (page.disposed) return;
      if (event.type === "closed") {
        closePage();
        return;
      }
      if (
        page.sizeHolder !== event.sizeHolder ||
        (event.sizeHolder === null && this.#local.has(presentation.sessionId))
      ) {
        page.sizeHolder = event.sizeHolder;
        if (event.sizeHolder === null) this.#follow(presentation, page);
        page.native.setStage(page.stage, { focused: this.#focused(presentation.owner) });
      }
      if (presentation.page === page && presentation.switching === null)
        this.#placed(presentation, page);
    });
    const navigationEvents = page.surface.page.nativeSurface?.onEvent((event) => {
      if ("navigationError" in event && page.recovering !== !!event.navigationError) {
        page.recovering = !!event.navigationError;
        if (presentation.page === page) this.#order(presentation.owner);
      }
      if (page.recovering && presentation.switching === page)
        this.#commitSwitch(presentation, page);
      else if (event.type === "loadingChanged") this.#navigation(presentation, page, false);
      else if (
        event.type === "frameNavigated" ||
        event.type === "sameDocumentNavigation" ||
        event.type === "titleChanged"
      )
        this.#navigation(presentation, page, true);
    });
    const gone = () => {
      this.#dismissAutofill(presentation);
      presentation.scene = null;
      this.#order(presentation.owner);
    };
    const autofillKeys = new AutofillKeys();
    const key = (event: Electron.Event, input: Input) => {
      if (switchingAway()) {
        event.preventDefault();
        return;
      }
      const outstanding = page.native.inputOutstanding();
      if (
        input.type === "keyDown" &&
        !input.alt &&
        (input.meta || input.control) &&
        ["=", "+", "-", "0"].includes(input.key) &&
        current() &&
        !outstanding
      ) {
        event.preventDefault();
        const factor =
          input.key === "0"
            ? 1
            : Math.min(
                5,
                Math.max(
                  0.25,
                  Math.round(contents.getZoomFactor() * 100 + (input.key === "-" ? -10 : 10)) / 100,
                ),
              );
        void this.#command(presentation, page, { type: "zoom.set", factor }).catch(this.#onError);
        return;
      }
      if (page.ignoreMenuShortcuts !== outstanding) {
        page.ignoreMenuShortcuts = outstanding;
        contents.setIgnoreMenuShortcuts(outstanding);
      }
      const autofill = autofillKeys.decide(
        input,
        current() && !outstanding && !!presentation.owner.autofill?.shown,
        contents.isFocused(),
      );
      const isAppShortcut = input.type === "keyDown" && desktopBrowserAppShortcut(input);
      const tabCommand = isAppShortcut ? workspaceTabCommand(input) : null;
      if (autofill.forward) {
        const autofillOnly =
          autofill.prevent ||
          !isAppShortcut ||
          tabCommand !== null ||
          desktopQuitShortcut(input, process.platform);
        this.#emit(presentation.owner, {
          type: "key",
          key: forwardedKey(input),
          ...(autofillOnly ? { autofillOnly: true } : {}),
        });
      }
      if (autofill.prevent) {
        event.preventDefault();
        return;
      }
      if (!isAppShortcut) return;
      event.preventDefault();
      if (outstanding || !current()) return;
      if (desktopQuitShortcut(input, process.platform)) this.#quit();
      else if (tabCommand?.type === "close-tab" && page.surface.page.requestHumanClose) {
        // Bind the request to this page. A dialog can outlive a tab switch.
        this.#emit(presentation.owner, {
          type: "close-requested",
          presentationId: presentation.id,
          revision: page.revision,
          surfaceId: page.surface.surfaceId,
          ...(input.isAutoRepeat ? { held: true as const } : {}),
        });
      } else if (tabCommand) {
        sendWorkspaceTabCommand(presentation.owner.contents, tabCommand);
      } else {
        if (desktopBrowserAppFocusShortcut(forwardedKey(input)))
          presentation.owner.contents.focus();
        if (!autofill.forward)
          this.#emit(presentation.owner, { type: "key", key: forwardedKey(input) });
      }
    };
    const find = (_event: Electron.Event, result: Electron.Result) => {
      if (current() && result.requestId === page.findRequestId)
        this.#emit(presentation.owner, {
          type: "find",
          presentationId: presentation.id,
          revision: page.revision,
          matches: result.matches,
          activeMatch: result.activeMatchOrdinal,
          final: result.finalUpdate,
        });
    };
    const fullscreen = (active: boolean) => {
      if (current()) this.#dismissAutofill(presentation);
      if (current())
        this.#emit(presentation.owner, {
          type: "fullscreen",
          presentationId: presentation.id,
          revision: page.revision,
          active,
        });
    };
    const enter = () => fullscreen(true);
    const leave = () => fullscreen(false);
    const context = (_event: Electron.Event, params: Electron.ContextMenuParams) => {
      if (
        page.native.takeContextMenuTrigger() !== "person" ||
        page.native.inputOutstanding() ||
        !current() ||
        presentation.owner.overlays.size > 0
      )
        return;
      const items: MenuItemConstructorOptions[] = [];
      const roles = (...names: NonNullable<Electron.MenuItemConstructorOptions["role"]>[]) => {
        for (const role of names) items.push({ role });
      };
      if (params.isEditable) {
        for (const suggestion of params.dictionarySuggestions)
          items.push({
            label: suggestion,
            click: () => {
              if (current()) contents.replaceMisspelling(suggestion);
            },
          });
        roles("undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll");
      } else if (params.selectionText) {
        roles("copy");
        if (process.platform === "darwin")
          items.push({
            label: "Look Up",
            click: () => {
              if (current()) contents.showDefinitionForSelection();
            },
          });
      }
      const open = (url: string) => {
        if (!current() || !isOpenableTabUrl(url)) return;
        page.native.openInNewTab(url, { background: true });
      };
      if (params.linkURL) {
        if (isOpenableTabUrl(params.linkURL))
          items.push({ label: "Open Link in New Tab", click: () => open(params.linkURL) });
        items.push({
          label: "Copy Link Address",
          click: () => {
            if (current()) void clipboard.writeText(params.linkURL).catch(this.#onError);
          },
        });
      }
      if (params.mediaType === "image") {
        if (isOpenableTabUrl(params.srcURL))
          items.push({ label: "Open Image in New Tab", click: () => open(params.srcURL) });
        items.push({
          label: "Copy Image",
          click: () => {
            if (current()) contents.copyImageAt(params.x, params.y);
          },
        });
        if (params.srcURL)
          items.push({
            label: "Copy Image Address",
            click: () => {
              if (current()) void clipboard.writeText(params.srcURL).catch(this.#onError);
            },
          });
      }
      const extensionItems =
        ProfileExtensions.of(contents.session)?.contextMenuItems(contents, params) ?? [];
      if (!items.length)
        items.push(
          {
            label: "Back",
            enabled: contents.navigationHistory.canGoBack(),
            click: () => {
              if (current()) contents.navigationHistory.goBack();
            },
          },
          {
            label: "Forward",
            enabled: contents.navigationHistory.canGoForward(),
            click: () => {
              if (current()) contents.navigationHistory.goForward();
            },
          },
          {
            label: "Reload",
            click: () => {
              if (current()) contents.reload();
            },
          },
        );
      const menu = Menu.buildFromTemplate(items);
      if (extensionItems.length) {
        menu.append(new MenuItem({ type: "separator" }));
        for (const item of extensionItems) menu.append(item);
      }
      menu.popup({
        window: presentation.owner.window,
        ...(params.frame ? { frame: params.frame } : {}),
      });
    };
    const extensionsChanged = ProfileExtensions.of(contents.session)?.onChange(() => {
      if (presentation.page === page && presentation.switching === null)
        this.#emit(presentation.owner, { type: "extensions", presentationId: presentation.id });
    });
    const mouse = (event: Electron.Event, input: Electron.MouseInputEvent) => {
      if (switchingAway()) {
        event.preventDefault();
        this.#inputWithheld(presentation, page, input.type);
        return;
      }
      this.#inputPassed(page);
      if (input.type === "mouseDown" && current()) this.#dismissAutofill(presentation);
      if (input.type === "mouseLeave" && current()) this.#pointerLeft(presentation, page, current);
    };
    const zoom = () => {
      if (current()) {
        this.#placed(presentation, page);
        this.#navigation(presentation, page, false);
      }
    };
    const resetKeys = () => {
      autofillKeys.reset();
    };
    contents.on("before-mouse-event", mouse);
    contents.on("zoom-changed", zoom);
    contents.on("before-input-event", key);
    contents.on("blur", resetKeys);
    contents.on("found-in-page", find);
    contents.on("enter-html-full-screen", enter);
    contents.on("leave-html-full-screen", leave);
    contents.on("context-menu", context);
    contents.on("render-process-gone", gone);
    return () => {
      extensionsChanged?.();
      passkeyInput?.();
      viewerInput?.();
      surfaceEvents();
      navigationEvents?.();
      if (!contents.isDestroyed()) {
        contents.off("before-mouse-event", mouse);
        contents.off("zoom-changed", zoom);
        contents.off("before-input-event", key);
        contents.off("blur", resetKeys);
        contents.off("found-in-page", find);
        contents.off("enter-html-full-screen", enter);
        contents.off("leave-html-full-screen", leave);
        contents.off("context-menu", context);
        contents.off("render-process-gone", gone);
      }
    };
  }

  #focused(owner: Owner): boolean {
    return (
      !owner.window.isDestroyed() &&
      owner.window.isFocused() &&
      owner.window.isVisible() &&
      !owner.window.isMinimized() &&
      !owner.screenLocked
    );
  }

  #hidden(owner: Owner): boolean {
    const window = owner.window;
    return (
      owner.screenLocked || window.isDestroyed() || !window.isVisible() || window.isMinimized()
    );
  }

  #nativeHolder(presentation: Presentation): string {
    return `native:${presentation.id}`;
  }

  #tokens(
    presentation: Presentation,
    page: PageSlot,
    token: (ownerId: number, connectionId: string, surfaceId: string) => string | null,
  ): Set<string> {
    const tokens = new Set<string>();
    for (const connectionId of this.#activeViewers(presentation)?.sockets ?? []) {
      const named = token(presentation.owner.contents.id, connectionId, page.surface.surfaceId);
      if (named) tokens.add(named);
    }
    return tokens;
  }

  #soleToken(
    presentation: Presentation,
    page: PageSlot,
    token: (ownerId: number, connectionId: string, surfaceId: string) => string | null,
  ): string | null {
    const tokens = this.#tokens(presentation, page, token);
    return tokens.size === 1 ? (tokens.values().next().value ?? null) : null;
  }

  #viewerHolder(presentation: Presentation, page: PageSlot): string | null {
    return this.#soleToken(presentation, page, (...socket) =>
      this.#transport.viewerConsumerToken(...socket),
    );
  }

  #viewerTokens(presentation: Presentation, page: PageSlot): Set<string> {
    return this.#tokens(presentation, page, (...socket) =>
      this.#transport.viewerConsumerToken(...socket),
    );
  }

  #preferredViewer(
    presentation: Presentation,
    page: PageSlot,
    tokens: Set<string>,
  ): string | undefined {
    for (const [connectionId, surfaceId] of this.#activeViewers(presentation)?.surfaces ?? []) {
      if (surfaceId !== page.surface.surfaceId) continue;
      const token = this.#transport.viewerConsumerToken(
        presentation.owner.contents.id,
        connectionId,
        surfaceId,
      );
      if (token && tokens.has(token)) return token;
    }
    return tokens.values().next().value;
  }

  #syncSizeHolders(viewers: ViewerConnections): void {
    for (const presentation of this.#presentations.values()) {
      if (this.#activeViewers(presentation) !== viewers) continue;
      const page = presentation.switching ?? presentation.page;
      if (!page || page.disposed) continue;
      const viewer = this.#preferredViewer(
        presentation,
        page,
        this.#viewerTokens(presentation, page),
      );
      if (viewer) page.surface.adoptViewportHolder(viewer);
      if (page.sizeHolder === null) this.#follow(presentation, page);
      else page.native.setStage(page.stage, { focused: this.#focused(presentation.owner) });
    }
  }

  #stage(presentation: Presentation): void {
    this.#passkeyChanged();
    const owner = presentation.owner;
    const focused = this.#focused(owner);
    const stage = this.#dips(presentation);
    for (const page of [presentation.page, presentation.switching]) {
      if (!page) continue;
      page.stage = stage;
      this.#follow(presentation, page);
      page.native.setStage(stage, { focused });
      page.native.setParked(this.#hidden(owner));
    }
    if (presentation.page) this.#placed(presentation, presentation.page);
  }

  #follow(presentation: Presentation, page: PageSlot): void {
    const canFollow = () =>
      !page.disposed &&
      this.#valid(presentation) &&
      this.#focused(presentation.owner) &&
      (presentation.switching ?? presentation.page) === page &&
      (presentation.switching === page || !this.#handoffPending(presentation, page));
    if (!canFollow()) return;
    const fallback = this.#nativeHolder(presentation);
    const viewers = this.#viewerTokens(presentation, page);
    const applied = page.surface.geometry();
    const holder = applied?.sizeHolder ?? null;
    if (holder !== null && holder !== fallback && !viewers.has(holder)) return;
    const person = applied?.geometry.person;
    if (
      holder !== null &&
      !page.following &&
      person?.width === page.stage.width &&
      person.height === page.stage.height &&
      !person.mobile
    )
      return;
    const following = page.surface.follow(
      () => {
        if (!canFollow()) return null;
        const { width, height } = page.stage;
        return { width, height };
      },
      holder ?? this.#preferredViewer(presentation, page, viewers) ?? fallback,
    );
    page.following = following;
    const settled = () => {
      if (page.following === following) page.following = null;
    };
    void following.then(settled, (error: unknown) => {
      settled();
      if (this.#valid(presentation) && !page.disposed) this.#onError(error);
    });
  }

  #dips(presentation: Presentation): DesktopWindowRect {
    const zoom = presentation.owner.contents.getZoomFactor();
    const rect = presentation.rect;
    const x = Math.round(rect.x * zoom);
    const y = Math.round(rect.y * zoom);
    return {
      x,
      y,
      width: Math.max(1, Math.round((rect.x + rect.width) * zoom) - x),
      height: Math.max(1, Math.round((rect.y + rect.height) * zoom) - y),
    };
  }
  #placed(presentation: Presentation, page: PageSlot): void {
    if (!page.placement || !this.#valid(presentation)) return;
    const applied = page.surface.geometry();
    if (!applied) return;
    const viewport = pageViewport(applied.geometry);
    const placedViewport = pageViewport({
      person: page.placement.bounds,
      agent: page.placement.emulation,
    });
    // Placement is reported before its ledger write completes. Wait for the
    // matching geometry revision before describing it to the renderer.
    if (viewport.width !== placedViewport.width || viewport.height !== placedViewport.height)
      return;
    const zoom = presentation.owner.contents.getZoomFactor();
    const css = (rect: DesktopWindowRect) => ({
      x: rect.x / zoom,
      y: rect.y / zoom,
      width: rect.width / zoom,
      height: rect.height / zoom,
    });
    this.#emit(presentation.owner, {
      type: "placed",
      sessionId: presentation.sessionId,
      surfaceId: page.surface.surfaceId,
      appZoomFactor: zoom,
      zoomFactor: page.native.view.webContents.getZoomFactor(),
      geometryRevision: applied.geometryRevision,
      viewport,
      presentationId: presentation.id,
      revision: page.revision,
      bounds: css(page.placement.bounds),
      croppedRight: page.placement.crop.right,
      croppedBottom: page.placement.crop.bottom,
      glass: this.#supportsGlass(),
      parked:
        (page.placement.overflowParked ?? page.placement.parked) &&
        !this.#hidden(presentation.owner),
      stage: css(this.#dips(presentation)),
    });
    this.#glass(presentation.owner);
    this.#autofill(presentation.owner);
  }

  #order(owner: Owner): void {
    if (owner.window.isDestroyed()) return;
    // The launcher alone moves a page between its own host and this window, so
    // a page parked out of a hidden window is never pulled back in here.
    const inWindow = new Set(owner.window.contentView.children);
    const views =
      owner.current?.page && inWindow.has(owner.current.page.native.view)
        ? [owner.current.page.native.view]
        : [];
    if (owner.overlays.size || !owner.current?.page || owner.current.page.recovering)
      views.push(owner.window.appView);
    const existing = owner.window.contentView.children.slice(-views.length);
    if (views.some((view, index) => existing[index] !== view)) {
      for (const view of views) owner.window.contentView.addChildView(view);
    }
    this.#glass(owner);
    this.#watchLayer(owner);
  }

  /**
   * What stands between the person's pointer and the presented page, read from the window as it
   * is: the order of its views, which window has focus, the overlays held and the page's state.
   */
  #coverState(owner: Owner, presentation: Presentation | null, page: PageSlot | null) {
    const now = Date.now();
    const children = owner.window.contentView.children;
    const appIndex = children.indexOf(owner.window.appView);
    const pageIndex = page ? children.indexOf(page.native.view) : -1;
    const focused = BaseWindow.getFocusedWindow();
    const overlays = [...owner.overlays.values()];
    let switchingMs = 0;
    for (const candidate of this.#presentations.values())
      if (candidate.owner === owner && candidate.switching)
        switchingMs = Math.max(switchingMs, now - candidate.switching.createdAt);
    return {
      // Electron's own ids for the window's and the page's contents: pair lines across windows.
      windowId: owner.contents.id,
      ...(page ? { pageId: page.native.view.webContents.id } : {}),
      windowFocused: owner.window.isFocused(),
      focusedWindow: focused === null ? "none" : focused === owner.window ? "self" : "other",
      pageInWindow: pageIndex >= 0,
      appLayerAbovePage: pageIndex >= 0 && appIndex > pageIndex,
      overlays: overlays.length,
      overlaySources: overlays
        .slice(0, 6)
        .map((overlay) => `${overlay.source ?? "unnamed"}:${now - overlay.acquiredAt}ms`)
        .join(";"),
      switchingMs,
      handoffPending: presentation && page ? this.#handoffPending(presentation, page) : false,
      recovering: page?.recovering ?? false,
      parked: page?.placement?.parked ?? false,
      glass: owner.glass?.visible ?? false,
      autofill: owner.autofill?.visible ?? false,
      screenLocked: owner.screenLocked,
    };
  }

  #pointerDiagnostic(page: PageSlot): PointerDiagnostic {
    let state = this.#pointerDiagnostics.get(page);
    if (!state) {
      state = {
        lostAt: -Infinity,
        lostSuppressed: 0,
        lostCheck: null,
        withheldSince: null,
        withheldLast: -Infinity,
        withheldAt: -Infinity,
        withheldSuppressed: 0,
      };
      this.#pointerDiagnostics.set(page, state);
    }
    return state;
  }

  /** Whether the cursor is over the page's view: off it, or on its very edge, a leave is real. */
  #cursorOverPage(owner: Owner, page: PageSlot): boolean {
    if (owner.window.isDestroyed() || page.disposed || page.placement?.parked) return false;
    const view = page.native.view.getBounds();
    const content = owner.window.getContentBounds();
    const cursor = screen.getCursorScreenPoint();
    const x = cursor.x - content.x - view.x;
    const y = cursor.y - content.y - view.y;
    return x >= 2 && y >= 2 && x <= view.width - 2 && y <= view.height - 2;
  }

  /**
   * The page was told the pointer left while the cursor is still over it. If no input reaches the
   * page for a moment, something took the pointer from it: logged with what covers the page, so a
   * page that stops hovering says why. Input that reaches the page first cancels the check.
   */
  #pointerLeft(presentation: Presentation, page: PageSlot, current: () => boolean): void {
    if (!this.#log) return;
    try {
      const state = this.#pointerDiagnostic(page);
      if (state.lostCheck || !this.#cursorOverPage(presentation.owner, page)) return;
      state.lostCheck = setTimeout(() => {
        state.lostCheck = null;
        this.#pointerLost(presentation, page, current, state);
      }, pointerLostSettleMs);
      state.lostCheck.unref?.();
    } catch {
      /* Diagnostics never affect input. */
    }
  }

  #pointerLost(
    presentation: Presentation,
    page: PageSlot,
    current: () => boolean,
    state: PointerDiagnostic,
  ): void {
    const log = this.#log;
    if (!log) return;
    try {
      if (!current() || !this.#cursorOverPage(presentation.owner, page)) return;
      const now = Date.now();
      if (now - state.lostAt < pointerDiagnosticIntervalMs) {
        state.lostSuppressed++;
        return;
      }
      const suppressed = state.lostSuppressed;
      state.lostAt = now;
      state.lostSuppressed = 0;
      log("desktop.browser.pointer-lost", {
        ...this.#coverState(presentation.owner, presentation, page),
        suppressed,
      });
    } catch {
      /* Diagnostics never affect input. */
    }
  }

  /** A run of the page's mouse input withheld (a switch or handoff away) that outlasts a switch. */
  #inputWithheld(presentation: Presentation, page: PageSlot, type: string): void {
    const log = this.#log;
    if (!log) return;
    try {
      const now = Date.now();
      const state = this.#pointerDiagnostic(page);
      if (state.withheldSince === null || now - state.withheldLast > withheldInputGapMs)
        state.withheldSince = now;
      state.withheldLast = now;
      if (now - state.withheldSince < withheldInputMinimumMs) return;
      if (now - state.withheldAt < pointerDiagnosticIntervalMs) {
        state.withheldSuppressed++;
        return;
      }
      const suppressed = state.withheldSuppressed;
      state.withheldAt = now;
      state.withheldSuppressed = 0;
      log("desktop.browser.input-withheld", {
        ...this.#coverState(presentation.owner, presentation, page),
        input: type,
        withheldMs: now - state.withheldSince,
        suppressed,
      });
    } catch {
      /* Diagnostics never affect input. */
    }
  }

  /** Input reached the page: it ends a run of withheld input and answers a pending leave check. */
  #inputPassed(page: PageSlot): void {
    const state = this.#pointerDiagnostics.get(page);
    if (!state) return;
    state.withheldSince = null;
    if (state.lostCheck) {
      clearTimeout(state.lostCheck);
      state.lostCheck = null;
    }
  }

  /** Logs the app layer standing above a page for long: a held overlay or a page never shown. */
  #watchLayer(owner: Owner): void {
    const log = this.#log;
    if (!log) return;
    try {
      const covers = () => {
        const children = owner.window.contentView.children;
        const appIndex = children.indexOf(owner.window.appView);
        return (
          appIndex > 0 && children.slice(0, appIndex).some((view) => view !== owner.window.appView)
        );
      };
      if (!covers()) {
        const layer = owner.layer;
        owner.layer = null;
        if (layer?.timer) clearTimeout(layer.timer);
        if (layer?.logged)
          log("desktop.browser.app-layer-released", {
            windowId: owner.contents.id,
            heldMs: Date.now() - layer.since,
          });
        return;
      }
      if (owner.layer) return;
      const layer: NonNullable<Owner["layer"]> = { since: Date.now(), timer: null, logged: false };
      owner.layer = layer;
      layer.timer = setTimeout(() => {
        layer.timer = null;
        try {
          if (owner.layer !== layer || owner.window.isDestroyed() || !covers()) return;
          layer.logged = true;
          const presentation = owner.current;
          const page = presentation?.page ?? null;
          log("desktop.browser.app-layer-held", {
            ...this.#coverState(owner, presentation, page),
            reason: owner.overlays.size
              ? "overlay"
              : !page
                ? "no-page"
                : page.recovering
                  ? "recovering"
                  : "other",
            heldMs: Date.now() - layer.since,
          });
        } catch {
          /* Diagnostics never affect presentation. */
        }
      }, appLayerHeldLogMs);
      layer.timer.unref?.();
    } catch {
      /* Diagnostics never affect presentation. */
    }
  }

  #supportsGlass(): boolean {
    // X11 without a compositor draws transparent children black; Linux uses app marks.
    return process.platform === "darwin" || process.platform === "win32";
  }
  #handoffPending(presentation: Presentation, page: PageSlot): boolean {
    const viewers = this.#activeViewers(presentation);
    return !!viewers?.observed && ![...viewers.surfaces.values()].includes(page.surface.surfaceId);
  }
  #glass(owner: Owner): void {
    const current = owner.current;
    const switching =
      (current?.page ? this.#handoffPending(current, current.page) : false) ||
      [...this.#presentations.values()].some(
        (candidate) => candidate.owner === owner && candidate.switching !== null,
      );
    const scene =
      switching || current?.page?.placement?.parked || current?.page?.recovering
        ? null
        : (current?.scene ?? null);
    if (
      !owner.glass &&
      this.#supportsGlass() &&
      owner.current?.page &&
      scene &&
      (scene.cursors.length || scene.croppedRight || scene.croppedBottom)
    )
      owner.glass = new PageGlass(owner.window, this.#glassPreload, this.#onError, () =>
        owner.autofill?.orderAboveGlass(),
      );
    owner.glass?.update(
      switching ? null : (owner.current?.page?.placement?.bounds ?? null),
      scene,
      !owner.overlays.size && owner.current !== null,
    );
    owner.autofill?.orderAboveGlass();
  }
  #autofill(owner: Owner): void {
    const presentation = owner.current;
    const page = presentation?.page;
    const scene = presentation?.autofill.scene ?? null;
    const geometry =
      scene && presentation && page?.placement && !page.placement.parked && !owner.overlays.size
        ? {
            page: page.placement.bounds,
            stage: this.#dips(presentation),
            pageZoom: page.native.view.webContents.getZoomFactor(),
            appZoom: owner.contents.getZoomFactor(),
          }
        : null;
    if (!owner.autofill && scene && this.#supportsGlass())
      owner.autofill = new PageAutofill(owner.window, this.#autofillPreload, {
        onError: this.#onError,
        dismiss: () => {
          if (owner.current) this.#dismissAutofill(owner.current);
        },
        choose: (sceneRevision, accountId) => {
          const current = owner.current;
          if (!current || !current.autofill.acceptsChoice(sceneRevision, accountId)) return;
          current.autofill.set(null);
          owner.autofill?.update(null, null);
          this.#emit(owner, {
            type: "autofill-choice",
            presentationId: current.id,
            sceneRevision,
            accountId,
          });
        },
      });
    owner.autofill?.update(scene, geometry);
  }
  #dismissAutofill(presentation: Presentation): void {
    const scene = presentation.autofill.scene;
    if (!scene) return;
    presentation.autofill.set(null);
    if (presentation.owner.current === presentation)
      presentation.owner.autofill?.update(null, null);
    this.#emit(presentation.owner, {
      type: "autofill-dismiss",
      presentationId: presentation.id,
      sceneRevision: scene.sceneRevision,
    });
  }
  #end(presentation: Presentation, reason: DesktopBrowserPresentationEnd): void {
    if (!this.#presentations.has(presentation.id)) return;
    const pageContents = presentation.page?.native.view.webContents;
    const pageHadFocus = pageContents && !pageContents.isDestroyed() && pageContents.isFocused();
    this.#dismissAutofill(presentation);
    this.#presentations.delete(presentation.id);
    const owner = presentation.owner;
    if (owner.current === presentation) owner.current = null;
    if (presentation.switching) this.#disposePage(presentation, presentation.switching);
    if (presentation.page) this.#disposePage(presentation, presentation.page);
    presentation.switching = null;
    presentation.page = null;
    this.#passkeyChanged();
    this.#order(owner);
    if (
      pageHadFocus &&
      !owner.window.isDestroyed() &&
      owner.window.isFocused() &&
      !owner.contents.isDestroyed()
    )
      owner.contents.focus();
    this.#forgetIdleViewers(owner.contents.id, this.#attached(presentation));
    this.#emit(owner, { type: "ended", presentationId: presentation.id, reason });
  }
  #disposePage(presentation: Presentation, page: PageSlot): void {
    if (page.disposed) return;
    page.disposed = true;
    try {
      page.findRequestId = null;
      if (!page.surface.page.isClosed())
        page.native.view.webContents.stopFindInPage("clearSelection");
      page.dispose();
      page.native.unmount();
    } finally {
      page.surface.release(this.#viewerTokens(presentation, page));
    }
  }
  #valid(presentation: Presentation): boolean {
    return this.#presentations.get(presentation.id) === presentation;
  }
  #owner(sender: WebContents): Owner {
    const owner = this.#owners.get(sender.id);
    if (!owner || sender.isDestroyed() || owner.window.isDestroyed())
      throw new BrowserPresentationUnavailable("renderer-gone");
    return owner;
  }
  #owned(sender: WebContents, id: DesktopBrowserPresentationId): Presentation | null {
    const presentation = this.#presentations.get(id);
    return presentation?.owner.contents === sender && this.#valid(presentation)
      ? presentation
      : null;
  }
  #target(sender: WebContents, target: DesktopBrowserPresentationTarget): Presentation | null {
    const presentation = this.#owned(sender, target.presentationId);
    return presentation?.revision === target.revision &&
      presentation.page?.revision === target.revision
      ? presentation
      : null;
  }
  #emit(owner: Owner, event: DesktopBrowserPresentationEvent): void {
    if (!owner.contents.isDestroyed())
      owner.contents.send(desktopBridgeChannels.browserPresentationEvent, event);
  }
}

function isOpenableTabUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function sameNavigationError(
  left: BrowserNavigationError | null,
  right: BrowserNavigationError | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.kind === right.kind &&
    left.code === right.code &&
    left.failedUrl === right.failedUrl &&
    left.detail === right.detail
  );
}

function sameTabHistory(
  left: BrowserTabHistory | undefined,
  right: BrowserTabHistory | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.index !== right.index || left.entries.length !== right.entries.length) return false;
  for (let i = 0; i < left.entries.length; i++) {
    const a = left.entries[i]!;
    const b = right.entries[i]!;
    if (a.index !== b.index || a.url !== b.url || a.title !== b.title) return false;
  }
  return true;
}

function forwardedKey(input: Input): DesktopForwardedKey {
  return {
    key: input.key,
    code: input.code || input.key,
    alt: input.alt,
    ctrl: input.control,
    meta: input.meta,
    shift: input.shift,
  };
}
