import { BrowserPresentationUnavailable } from "../bridge/browser-presentation-result.js";
import {
  clipboard,
  Menu,
  MenuItem,
  type Input,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";
import {
  pageViewport,
  type NativePresentationSource,
  type PresentedSurface,
} from "@opensteer/browser-runtime-core";
import type { BrowserSessionId, BrowserSurfaceId } from "@opensteer/protocol/browser";
import {
  DesktopBrowserPresentationIdSchema,
  type DesktopBrowserAutofillInput,
  type DesktopBrowserExtensionActivation,
  type DesktopBrowserExtensionRemoval,
  type DesktopBrowserExtensions,
  type DesktopBrowserFindInput,
  type DesktopBrowserGlassInput,
  type DesktopBrowserOverlayBacking,
  type DesktopBrowserOverlayInput,
  type DesktopBrowserOverlayMode,
  type DesktopBrowserPresentInput,
  type DesktopBrowserPresentResult,
  type DesktopBrowserPresentationEnd,
  type DesktopBrowserPresentationEvent,
  type DesktopBrowserPresentationId,
  type DesktopBrowserPresentationTarget,
  type DesktopBrowserPresentationUpdateInput,
  type DesktopForwardedKey,
  type DesktopGlassScene,
  type DesktopWindowRect,
} from "@opensteer/protocol/desktop";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { desktopQuitShortcut, type ElectronAppWindow } from "../app/electron-window.js";
import {
  desktopBrowserAppFocusShortcut,
  desktopBrowserAppShortcut,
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
import { PageGlass } from "./page-glass.js";
import { ProfileExtensions } from "./profile-extensions.js";
import { PageAutofill } from "./page-autofill.js";
import { PageStage, type PageStageMode } from "./page-stage.js";
import { AutofillKeys, AutofillSceneState } from "./autofill-state.js";

interface Authority {
  sockets: Set<string>;
  /** True once the transport has reported control presentation state for this session. */
  observed: boolean;
  /** Latest selected control-socket presentation surface per live connectionId. */
  surfaces: Map<string, string | null>;
}
interface PageSlot {
  readonly surface: PresentedSurface;
  readonly native: ElectronPagePresentation;
  revision: number;
  findRequestId: number | null;
  dispose(): void;
  placement: NativePlacement | null;
  following: Promise<void> | null;
  followPending: boolean;
  followAgain: boolean;
  followEpoch: number;
  disposed: boolean;
  ignoreMenuShortcuts: boolean | null;
}
interface Presentation {
  readonly id: DesktopBrowserPresentationId;
  readonly owner: Owner;
  readonly sessionId: BrowserSessionId;
  readonly source: NativePresentationSource;
  readonly authority: Authority;
  rect: DesktopWindowRect;
  revision: number;
  page: PageSlot | null;
  /** Incoming page mounted while awaiting its first placement/attachment; never paint-gated. */
  switching: PageSlot | null;
  scene: DesktopGlassScene | null;
  readonly autofill: AutofillSceneState;
}
interface Owner {
  readonly window: ElectronAppWindow;
  readonly contents: WebContents;
  readonly overlays: Map<string, DesktopBrowserOverlayMode>;
  stage: PageStage | null;
  glass: PageGlass | null;
  autofill: PageAutofill | null;
  current: Presentation | null;
  restore: { presentation: Presentation; revision: number } | null;
  pageHadFocus: boolean;
  hardReload: boolean;
  windowFocused: boolean;
  stageFocused: boolean;
  groupFocused: boolean;
  blurTimer: ReturnType<typeof setTimeout> | null;
}

/** Main owns locality and socket authority; the engine alone writes page view bounds. */
export class DesktopBrowserPresentationManager {
  readonly #sources = new Set<NativePresentationSource>();
  readonly #owners = new Map<number, Owner>();
  readonly #passkeyListeners = new Set<() => void>();
  readonly #presentations = new Map<DesktopBrowserPresentationId, Presentation>();
  readonly #authority = new Map<number, Map<BrowserSessionId, Authority>>();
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
  readonly #quit: () => void;
  readonly #unsubscribe: () => void;
  readonly #unsubscribeControl: () => void;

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
    quit: () => void;
  }) {
    this.#transport = options.transport;
    this.#glassPreload = options.glassPreload;
    this.#autofillPreload = options.autofillPreload;
    this.#onError = options.onError;
    this.#quit = options.quit;
    this.#unsubscribe = options.transport.observeBrowserSockets((event) => this.#socket(event));
    this.#unsubscribeControl =
      options.transport.observeBrowserControl?.((event) => {
        if (event.type !== "presentation") return;
        const authority = this.#authority.get(event.ownerId)?.get(event.sessionId);
        if (!authority) return;
        authority.observed = true;
        if (event.selected === false) authority.surfaces.delete(event.connectionId);
        else authority.surfaces.set(event.connectionId, event.surfaceId);
        const owner = this.#owners.get(event.ownerId);
        const current = owner?.current;
        if (!owner || !current || current.sessionId !== event.sessionId || !current.page) return;
        if (this.#handoffPending(current, current.page)) {
          this.#dismissAutofill(current);
          if (current.page.native.view.webContents.isFocused() && !owner.contents.isDestroyed())
            owner.contents.focus();
        }
        this.#glass(owner);
        this.#passkeyChanged();
      }) ?? (() => undefined);
  }

  registerSource(source: NativePresentationSource): () => void {
    this.#sources.add(source);
    this.#passkeyChanged();
    return () => {
      this.#sources.delete(source);
      this.#passkeyChanged();
      for (const presentation of this.#presentations.values())
        if (presentation.source === source) this.#end(presentation, "runtime-stopped");
    };
  }

  attachWindow(window: ElectronAppWindow): void {
    const contents = window.webContents;
    const initiallyFocused = !window.isDestroyed() && window.isFocused();
    const owner: Owner = {
      window,
      contents,
      overlays: new Map(),
      current: null,
      restore: null,
      pageHadFocus: false,
      hardReload: false,
      stage: null,
      glass: null,
      autofill: null,
      windowFocused: initiallyFocused,
      stageFocused: false,
      groupFocused: initiallyFocused,
      blurTimer: null,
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
      releasePresentations();
      if (contents.isDestroyed()) this.#transport.closeSocketsForOwner(contents.id);
      if (owner.blurTimer) clearTimeout(owner.blurTimer);
      owner.blurTimer = null;
      owner.stage?.close();
      owner.glass?.close();
      owner.autofill?.close();
      this.#owners.delete(contents.id);
    });
    window.on("focus", () => {
      owner.windowFocused = true;
      this.#syncFocus(owner, false);
    });
    window.on("blur", () => {
      owner.windowFocused = false;
      this.#syncFocus(owner, true);
    });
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
    // a phone's Watch and an agent until the window comes back.
    const park = () => {
      const parked = window.isDestroyed() || !window.isVisible() || window.isMinimized();
      for (const presentation of this.#presentations.values())
        if (presentation.owner === owner)
          for (const page of [presentation.page, presentation.switching])
            page?.native.setParked(parked);
    };
    for (const event of ["hide", "minimize", "show", "restore"] as const)
      windowEvents.on(event, park);
  }

  isLocal(sessionId: BrowserSessionId): boolean {
    return [...this.#sources].some((source) => source.hasSession(sessionId));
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
      presentation.sessionId !== sessionId ||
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
    const authority = this.#authority.get(sender.id)?.get(input.sessionId);
    if (!authority?.sockets.size) throw new BrowserPresentationUnavailable("not-admitted");
    const presentation: Presentation = {
      id: DesktopBrowserPresentationIdSchema.parse(globalThis.crypto.randomUUID()),
      owner,
      source,
      sessionId: input.sessionId,
      authority,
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
  ): Promise<{ revision: number }> {
    const presentation = this.#owned(sender, input.presentationId);
    if (!presentation) throw new BrowserPresentationUnavailable("renderer-gone");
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
        if (presentation.switching) this.#disposePage(presentation.switching);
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

  windowFocused(sender: WebContents): boolean {
    return this.#isFocused(this.#owner(sender));
  }

  async captureOverlayBacking(sender: WebContents): Promise<DesktopBrowserOverlayBacking> {
    const owner = this.#owner(sender);
    const presentation = owner.current;
    const page = presentation?.page;
    if (!owner.stage || !presentation || !page || page.disposed) return null;
    const contents = page.native.view.webContents;
    if (
      (typeof contents.isDestroyed === "function" && contents.isDestroyed()) ||
      contents.isCrashed() ||
      typeof contents.capturePage !== "function"
    )
      return null;
    try {
      const image = await withTimeout(contents.capturePage(), 150, {
        timeoutError: () => new Error("Overlay backing capture timed out."),
      });
      if (
        page.disposed ||
        owner.current !== presentation ||
        presentation.page !== page ||
        image.isEmpty()
      )
        return null;
      const { width, height } = image.getSize();
      if (width <= 0 || height <= 0) return null;
      const jpeg = image.toJPEG(92);
      if (!jpeg.byteLength) return null;
      return {
        bytes: Uint8Array.from(jpeg),
        height,
        mimeType: "image/jpeg",
        presentationId: presentation.id,
        revision: page.revision,
        surfaceId: page.surface.surfaceId,
        width,
      };
    } catch {
      return null;
    }
  }

  acquireOverlay(sender: WebContents, input: DesktopBrowserOverlayInput): void {
    const owner = this.#owner(sender);
    const mode: DesktopBrowserOverlayMode = input.mode ?? "cover";
    if (owner.overlays.get(input.overlayId) === mode) return;
    if (!owner.overlays.size) {
      owner.restore = owner.current
        ? { presentation: owner.current, revision: owner.current.revision }
        : null;
      owner.pageHadFocus = owner.current?.page?.native.view.webContents.isFocused() ?? false;
    }
    if (owner.current) this.#dismissAutofill(owner.current);
    owner.overlays.set(input.overlayId, mode);
    if (!owner.current?.page) return;
    this.#order(owner);
    if (this.#isFocused(owner)) {
      if (typeof owner.window.focus === "function") owner.window.focus();
      owner.contents.focus();
    }
  }

  releaseOverlay(sender: WebContents, input: DesktopBrowserOverlayInput): void {
    const owner = this.#owner(sender);
    const hadCover = this.#hasCoverOverlay(owner);
    if (!owner.overlays.delete(input.overlayId)) return;
    const hasCover = this.#hasCoverOverlay(owner);
    if (hadCover !== hasCover || !owner.overlays.size) this.#order(owner);
    if (owner.overlays.size) return;
    if (
      owner.pageHadFocus &&
      owner.restore?.presentation === owner.current &&
      owner.restore?.revision === owner.current?.revision &&
      owner.current &&
      this.#valid(owner.current) &&
      this.#isFocused(owner)
    ) {
      owner.stage?.focus();
      owner.current.page?.native.view.webContents.focus();
    }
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
      !this.#isFocused(presentation.owner)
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
      this.#isFocused(presentation.owner)
    ) {
      presentation.owner.stage?.focus();
      presentation.page?.native.view.webContents.focus();
    }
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
        (owner) => owner.hardReload && !owner.window.isDestroyed() && this.#isFocused(owner),
      );
  }

  /** Menu accelerators are page-first: Chromium calls these only after page dispatch. */
  menuKey(key: DesktopForwardedKey): void {
    const owner = [...this.#owners.values()].find((candidate) => this.#isFocused(candidate));
    if (!owner) return;
    const page = owner.current?.page;
    if (page?.native.view.webContents.isFocused() && page.native.inputOutstanding()) return;
    if (key.shift && key.key.toLowerCase() === "r" && !owner.hardReload) return;
    if (key.key === "Escape" && page && !page.native.view.webContents.isFocused()) return;
    if (desktopBrowserAppFocusShortcut(key)) {
      if (typeof owner.window.focus === "function") owner.window.focus();
      owner.contents.focus();
    }
    this.#emit(owner, { type: "key", key });
  }

  endAll(): void {
    for (const presentation of this.#presentations.values()) this.#end(presentation, "released");
  }
  dispose(): void {
    this.endAll();
    this.#unsubscribe();
    this.#unsubscribeControl();
    this.#passkeyListeners.clear();
    for (const owner of this.#owners.values()) {
      if (owner.blurTimer) clearTimeout(owner.blurTimer);
      owner.blurTimer = null;
      owner.stage?.close();
      owner.glass?.close();
      owner.autofill?.close();
    }
  }

  #socket(event: DesktopBrowserSocketObservation): void {
    let sessions = this.#authority.get(event.ownerId);
    if (!sessions) {
      sessions = new Map();
      this.#authority.set(event.ownerId, sessions);
    }
    let authority = sessions.get(event.sessionId);
    if (!authority) {
      authority = { sockets: new Set(), observed: false, surfaces: new Map() };
      sessions.set(event.sessionId, authority);
    }
    if (event.type === "admitted") authority.sockets.add(event.connectionId);
    if (event.type === "closed") {
      authority.surfaces.delete(event.connectionId);
      const owner = this.#owners.get(event.ownerId);
      if (owner?.current?.sessionId === event.sessionId) {
        this.#glass(owner);
        this.#passkeyChanged();
      }
    }
    if (
      event.type !== "closed" ||
      !authority.sockets.delete(event.connectionId) ||
      authority.sockets.size
    )
      return;
    for (const presentation of this.#presentations.values())
      if (
        presentation.owner.contents.id === event.ownerId &&
        presentation.sessionId === event.sessionId
      )
        this.#end(presentation, "access-ended");
  }

  #swap(presentation: Presentation, surfaceId: BrowserSurfaceId): void {
    const surface = presentation.source.presentSurface(presentation.sessionId, surfaceId);
    if (!surface) throw new BrowserPresentationUnavailable("page-unavailable");
    const native = electronPagePresentation(surface.page);
    if (!native || native.view.webContents.isCrashed()) {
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
      this.#disposePage(presentation.switching);
      presentation.switching = null;
    }
    const page: PageSlot = {
      surface,
      native,
      revision: presentation.revision,
      findRequestId: null,
      placement: null,
      following: null,
      followPending: false,
      followAgain: false,
      followEpoch: 0,
      disposed: false,
      ignoreMenuShortcuts: null,
      dispose: () => undefined,
    };
    const owner = presentation.owner;
    presentation.switching = page;
    const disposeEvents = this.#observePage(presentation, page);
    page.dispose = disposeEvents;
    const parked = !owner.window.isVisible() || owner.window.isMinimized();
    try {
      // A surface change cleared this presentation's scene; its glass goes now
      // while the outgoing page remains visually on-stage (inert, unfocused)
      // until the incoming page attaches.
      if (
        owner.current?.page?.native.view.webContents.isFocused() &&
        !owner.contents.isDestroyed()
      ) {
        if (typeof owner.window.focus === "function") owner.window.focus();
        owner.contents.focus();
      }
      this.#glass(owner);
      this.#passkeyChanged();
      const stage = this.#supportsGlass() ? this.#ensureStage(owner) : null;
      const mountWindow = stage ? stage.window : owner.window;
      const focused = this.#isFocused(owner);
      native.mount(
        mountWindow,
        this.#dips(presentation),
        (placement) => {
          if (
            !this.#valid(presentation) ||
            (presentation.switching !== page && presentation.page !== page)
          )
            return;
          const first = !page.placement;
          page.placement = placement;
          if (presentation.switching === page) {
            this.#commitSwitch(presentation, page);
            return;
          }
          if (first) this.#order(owner);
          if (owner.current === presentation) this.#placed(presentation, page);
        },
        parked,
        stage ? { localOrigin: true, followsPerson: focused, appWindow: owner.window } : undefined,
      );
      if (!page.disposed) {
        if (parked) native.setParked(true);
        native.setStage(this.#dips(presentation), focused);
        this.#follow(presentation, page);
      }
    } catch (error) {
      if (presentation.switching === page) presentation.switching = null;
      this.#disposePage(page);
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
    owner.current = presentation;
    if (oldPage && oldPage !== page) this.#disposePage(oldPage);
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
    // A presentation shared by several viewers cannot say which of them acted.
    const soleToken = (
      token: (ownerId: number, connectionId: string, surfaceId: string) => string | null,
    ) => {
      const tokens = new Set<string>();
      for (const connectionId of presentation.authority.sockets) {
        const named = token(presentation.owner.contents.id, connectionId, page.surface.surfaceId);
        if (named) tokens.add(named);
      }
      return tokens.size === 1 ? (tokens.values().next().value ?? null) : null;
    };
    const passkeyInput = page.surface.page.observePasskeyInput?.(() => {
      if (current())
        page.surface.passkeyInput?.(
          soleToken((...socket) => this.#transport.passkeyConsumerToken(...socket)),
        );
    });
    // Heard before the page acts on the input, so a popup it opens finds it.
    const viewerInput = page.surface.page.observeHumanInput?.(() => {
      if (current())
        page.surface.viewerInput?.(
          soleToken((...socket) => this.#transport.viewerConsumerToken(...socket)),
        );
    });
    const closePage = () => {
      if (presentation.page === page && presentation.switching !== null) {
        presentation.page = null;
        this.#disposePage(page);
        this.#order(presentation.owner);
        return;
      }
      this.#end(presentation, "page-closed");
    };
    const surfaceEvents = page.surface.onEvent((event) => {
      if (event.type === "closed") closePage();
      else {
        const stage = this.#dips(presentation);
        if (
          this.#isFocused(presentation.owner) &&
          (event.geometry.person.width !== stage.width ||
            event.geometry.person.height !== stage.height)
        )
          this.#follow(presentation, page);
        if (presentation.page === page && presentation.switching === null)
          this.#placed(presentation, page);
      }
    });
    const gone = () => closePage();
    const autofillKeys = new AutofillKeys();
    const key = (event: Electron.Event, input: Input) => {
      if (switchingAway()) {
        event.preventDefault();
        return;
      }
      const outstanding = page.native.inputOutstanding();
      if (page.ignoreMenuShortcuts !== outstanding) {
        page.ignoreMenuShortcuts = outstanding;
        contents.setIgnoreMenuShortcuts(outstanding);
      }
      const autofill = autofillKeys.decide(
        input,
        current() && !outstanding && !!presentation.owner.autofill?.shown,
        contents.isFocused(),
      );
      if (autofill.forward)
        this.#emit(presentation.owner, { type: "key", key: forwardedKey(input) });
      if (autofill.prevent) {
        event.preventDefault();
        return;
      }
      if (input.type !== "keyDown" || !desktopBrowserAppShortcut(input)) return;
      event.preventDefault();
      if (outstanding || !current()) return;
      const tabCommand = workspaceTabCommand(input);
      if (desktopQuitShortcut(input, process.platform)) this.#quit();
      else if (tabCommand) {
        if (!presentation.owner.contents.isDestroyed())
          presentation.owner.contents.send(desktopBridgeChannels.workspaceTabCommand, tabCommand);
      } else {
        if (desktopBrowserAppFocusShortcut(forwardedKey(input))) {
          if (typeof presentation.owner.window.focus === "function")
            presentation.owner.window.focus();
          presentation.owner.contents.focus();
        }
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
        window: presentation.owner.stage?.window ?? presentation.owner.window,
        ...(params.frame ? { frame: params.frame } : {}),
      });
    };
    const extensionsChanged = ProfileExtensions.of(contents.session)?.onChange(() => {
      if (presentation.page === page && presentation.switching === null)
        this.#emit(presentation.owner, { type: "extensions", presentationId: presentation.id });
    });
    let swallowUntilMouseUp = false;
    const mouse = (event: Electron.Event, input: Electron.MouseInputEvent) => {
      if (switchingAway()) {
        event.preventDefault();
        return;
      }
      if (!current()) return;
      if (input.type === "mouseDown") {
        this.#dismissAutofill(presentation);
        if (presentation.owner.overlays.size > 0 && !this.#hasCoverOverlay(presentation.owner)) {
          event.preventDefault();
          swallowUntilMouseUp = true;
          if (this.#isFocused(presentation.owner)) {
            if (typeof presentation.owner.window.focus === "function")
              presentation.owner.window.focus();
            presentation.owner.contents.focus();
          }
          this.#emit(presentation.owner, { type: "overlay-outside-pointer" });
        }
      } else if (input.type === "mouseUp" && swallowUntilMouseUp) {
        swallowUntilMouseUp = false;
        event.preventDefault();
      }
    };
    const zoom = () => {
      if (current()) this.#autofill(presentation.owner);
    };
    const resetKeys = () => {
      swallowUntilMouseUp = false;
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
      contents.off("before-mouse-event", mouse);
      contents.off("zoom-changed", zoom);
      contents.off("before-input-event", key);
      contents.off("blur", resetKeys);
      contents.off("found-in-page", find);
      contents.off("enter-html-full-screen", enter);
      contents.off("leave-html-full-screen", leave);
      contents.off("context-menu", context);
      contents.off("render-process-gone", gone);
    };
  }

  #isFocused(owner: Owner): boolean {
    return (
      (!owner.window.isDestroyed() && owner.windowFocused) ||
      (owner.stage !== null && owner.stageFocused)
    );
  }

  #syncFocus(owner: Owner, fromBlur: boolean): void {
    const focused = this.#isFocused(owner);
    if (focused) {
      if (owner.blurTimer) {
        clearTimeout(owner.blurTimer);
        owner.blurTimer = null;
      }
      if (!owner.groupFocused) {
        owner.groupFocused = true;
        this.#applyFocus(owner, true);
      }
      return;
    }
    // Switching focus between the main app window and its child PageStage fires
    // blur on one right before focus on the sibling. Coalesce across that turn
    // only while a visible PageStage exists; otherwise apply blur immediately.
    if (fromBlur && owner.stage?.isVisible()) {
      owner.blurTimer ??= setTimeout(() => {
        owner.blurTimer = null;
        if (!this.#isFocused(owner) && owner.groupFocused) {
          owner.groupFocused = false;
          this.#applyFocus(owner, false);
        }
      }, 0);
      return;
    }
    if (owner.blurTimer) {
      clearTimeout(owner.blurTimer);
      owner.blurTimer = null;
    }
    if (owner.groupFocused) {
      owner.groupFocused = false;
      this.#applyFocus(owner, false);
    }
  }

  #applyFocus(owner: Owner, focused: boolean): void {
    if (!focused && owner.current) this.#dismissAutofill(owner.current);
    this.#navigationMenu();
    this.#emit(owner, { type: "window-focus", focused });
    owner.stage?.sync();
    for (const presentation of this.#presentations.values())
      if (presentation.owner === owner) this.#stage(presentation);
  }

  #ensureStage(owner: Owner): PageStage {
    owner.stage ??= new PageStage(owner.window, {
      isGroupFocused: () => this.#isFocused(owner),
      onFocusChange: (focused) => {
        owner.stageFocused = focused;
        this.#syncFocus(owner, !focused);
      },
      onOrdered: () => {
        owner.glass?.orderAboveStage();
        owner.autofill?.orderAboveGlass();
      },
    });
    return owner.stage;
  }

  #stage(presentation: Presentation): void {
    this.#passkeyChanged();
    const focused = this.#isFocused(presentation.owner);
    for (const page of [presentation.page, presentation.switching]) {
      if (!page) continue;
      page.native.setStage(this.#dips(presentation), focused);
      this.#follow(presentation, page);
    }
    if (presentation.page) this.#placed(presentation, presentation.page);
  }
  #follow(presentation: Presentation, page: PageSlot): void {
    if (!this.#isFocused(presentation.owner)) {
      page.followEpoch += 1;
      page.followPending = false;
      page.followAgain = false;
      return;
    }
    if (page.following) {
      // Pending follows read the latest stage at execution. Once executing,
      // remember one more follow; explicit Fit/agent writes keep their own place.
      if (!page.followPending) page.followAgain = true;
      return;
    }
    const epoch = page.followEpoch;
    page.followPending = true;
    const operation = page.surface.follow(() => {
      page.followPending = false;
      if (
        page.disposed ||
        epoch !== page.followEpoch ||
        !this.#valid(presentation) ||
        !this.#isFocused(presentation.owner)
      )
        return null;
      const { width, height } = this.#dips(presentation);
      return { width, height };
    });
    page.following = operation;
    void operation
      .catch((error: unknown) => {
        if (this.#valid(presentation) && !page.disposed) this.#onError(error);
      })
      .finally(() => {
        page.following = null;
        if (page.followAgain && !page.disposed) {
          page.followAgain = false;
          this.#follow(presentation, page);
        }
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
    // Keep the stage window in lockstep with the view's native bounds even
    // before the queued ledger follow commits the matching geometry revision.
    if (presentation.owner.current === presentation) {
      presentation.owner.stage?.update(
        page.placement.bounds,
        this.#stageMode(presentation.owner),
      );
    }
    const applied = page.surface.geometry();
    if (!applied) return;
    const viewport = pageViewport(applied.geometry);
    const placedViewport = pageViewport({
      person: page.placement.bounds,
      agent: page.placement.emulation,
    });
    // A focused stage can reach native bounds ahead of its queued ledger follow.
    // Never label that placement with the previous viewport's geometry revision.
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
      geometryRevision: applied.geometryRevision,
      viewport,
      presentationId: presentation.id,
      revision: page.revision,
      bounds: css(page.placement.bounds),
      croppedRight: page.placement.crop.right,
      croppedBottom: page.placement.crop.bottom,
      glass: this.#supportsGlass(),
      stage: css(this.#dips(presentation)),
    });
    this.#glass(presentation.owner);
    this.#autofill(presentation.owner);
  }
  #hasCoverOverlay(owner: Owner): boolean {
    for (const mode of owner.overlays.values()) if (mode === "cover") return true;
    return false;
  }

  #stageMode(owner: Owner): PageStageMode {
    if (!owner.current?.page) return "hidden";
    return this.#hasCoverOverlay(owner) ? "covered" : "front";
  }

  #order(owner: Owner): void {
    if (owner.window.isDestroyed()) return;
    // The launcher alone moves a page between its own host and this window, so
    // a page parked out of a hidden window is never pulled back in here.
    if (owner.stage) {
      const inStage = new Set(owner.stage.window.contentView.children);
      const views =
        owner.current?.page && inStage.has(owner.current.page.native.view)
          ? [owner.current.page.native.view]
          : [];
      owner.stage.orderViews(views);
      owner.stage.update(
        owner.current?.page?.placement?.bounds ?? null,
        this.#stageMode(owner),
      );
    } else {
      const inWindow = new Set(owner.window.contentView.children);
      const views =
        owner.current?.page && inWindow.has(owner.current.page.native.view)
          ? [owner.current.page.native.view]
          : [];
      if (this.#hasCoverOverlay(owner) || !owner.current?.page) views.push(owner.window.appView);
      const existing = owner.window.contentView.children.slice(-views.length);
      if (views.some((view, index) => existing[index] !== view)) {
        for (const view of views) owner.window.contentView.addChildView(view);
      }
    }
    this.#glass(owner);
  }
  #supportsGlass(): boolean {
    // X11 without a compositor draws transparent children black; Linux uses app marks.
    return process.platform === "darwin" || process.platform === "win32";
  }
  #handoffPending(presentation: Presentation, page: PageSlot): boolean {
    return (
      presentation.authority.observed &&
      ![...presentation.authority.surfaces.values()].includes(page.surface.surfaceId)
    );
  }
  #glass(owner: Owner): void {
    const current = owner.current;
    const switching =
      (current?.page ? this.#handoffPending(current, current.page) : false) ||
      [...this.#presentations.values()].some(
        (candidate) => candidate.owner === owner && candidate.switching !== null,
      );
    const scene = switching ? null : (owner.current?.scene ?? null);
    if (
      !owner.glass &&
      this.#supportsGlass() &&
      owner.current?.page &&
      scene &&
      (scene.cursors.length || scene.croppedRight || scene.croppedBottom)
    )
      owner.glass = new PageGlass(
        owner.window,
        this.#glassPreload,
        this.#onError,
        () => owner.autofill?.orderAboveGlass(),
        () => this.#isFocused(owner),
        () =>
          owner.stage?.isVisible() && !owner.stage.window.isDestroyed()
            ? owner.stage.window.getMediaSourceId()
            : null,
      );
    owner.glass?.update(
      switching ? null : (owner.current?.page?.placement?.bounds ?? null),
      scene,
      !this.#hasCoverOverlay(owner) && owner.current !== null,
    );
    owner.autofill?.orderAboveGlass();
  }
  #autofill(owner: Owner): void {
    const presentation = owner.current;
    const page = presentation?.page;
    const scene = presentation?.autofill.scene ?? null;
    const geometry =
      scene && presentation && page?.placement && !owner.overlays.size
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
        isGroupFocused: () => this.#isFocused(owner),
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
    this.#dismissAutofill(presentation);
    this.#presentations.delete(presentation.id);
    const owner = presentation.owner;
    if (owner.current === presentation) owner.current = null;
    if (presentation.switching) this.#disposePage(presentation.switching);
    if (presentation.page) this.#disposePage(presentation.page);
    presentation.switching = null;
    presentation.page = null;
    this.#passkeyChanged();
    this.#order(owner);
    this.#emit(owner, { type: "ended", presentationId: presentation.id, reason });
  }
  #disposePage(page: PageSlot): void {
    if (page.disposed) return;
    page.disposed = true;
    page.followEpoch += 1;
    page.followAgain = false;
    try {
      page.findRequestId = null;
      if (!page.surface.page.isClosed())
        page.native.view.webContents.stopFindInPage("clearSelection");
      page.dispose();
      page.native.unmount();
    } finally {
      page.surface.release();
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
