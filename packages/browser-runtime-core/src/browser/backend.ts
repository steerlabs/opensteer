import type { BrowserNavigationError, BrowserTabHistory } from "@opensteer/core";
import type { BrowserCdpBackend, CdpChannel, CdpParameters } from "@opensteer/browser-core";
import type { BrowserCookie } from "@opensteer/browser-profile/cookies";
import type {
  BrowserCaptureDescriptor,
  BrowserEngine,
  BrowserSessionId,
  BrowserSurfaceId,
  LocalProfileBinding,
} from "@opensteer/protocol/browser";
import type { PageEndReason } from "./page-ownership.js";
import type { SiteStorage } from "./site-storage.js";
import type { PageSize, PersonViewport } from "./surface-ledger.js";
import type { ViewportCapture, ViewportCaptureRequest } from "./viewport-capture.js";

export interface CdpSession extends CdpChannel {
  guardInput?<T>(
    method: string,
    parameters: Record<string, unknown> | undefined,
    send: () => Promise<T>,
  ): Promise<T>;
  /** Present on channels that can size the backing surface separately and keep input in CSS pixels. */
  readonly rasterScale?: number | undefined;
  /** Keeps native compositing demanded across an atomic screencast restart. */
  retainRendering?(): () => void;
  close(): Promise<void>;
  detach(): Promise<void>;
  off(event: string, listener: (parameters: unknown) => void): void;
  on(event: string, listener: (parameters: unknown) => void): void;
  send<Result = unknown>(method: string, parameters?: Record<string, unknown>): Promise<Result>;
}

/** Keep the page's input observer off the raw transport, which an agent may also use. */
export function pageCdp(raw: CdpSession): CdpSession {
  const page: CdpSession = {
    get rasterScale() {
      return raw.rasterScale;
    },
    ...(raw.retainRendering && { retainRendering: raw.retainRendering.bind(raw) }),
    ...(raw.cancelDragging && { cancelDragging: raw.cancelDragging.bind(raw) }),
    close: raw.close.bind(raw),
    detach: raw.detach.bind(raw),
    on: raw.on.bind(raw),
    off: raw.off.bind(raw),
    onEvent: raw.onEvent.bind(raw),
    send<T>(method: string, params?: Record<string, unknown>) {
      const send = () => raw.send<T>(method, params);
      return page.guardInput?.(method, params, send) ?? send();
    },
  };
  return page;
}

/**
 * The whole geometry the ledger gives a page: the person's size and the
 * agent's device-metrics override exactly as the ledger accepted it, with a
 * zero width or height already resolved to the person's size.
 */
export interface PageGeometry {
  readonly agent: CdpParameters | null;
  readonly person: PersonViewport;
}

/** The CSS size a page is laid out at: the agent's override when it has one, else the person's size. */
export function pageViewport(geometry: PageGeometry): PageSize {
  const { width, height } = geometry.agent ?? geometry.person;
  return { height: Number(height), width: Number(width) };
}

/** A person's input an engine saw arrive at the page itself, never an agent's. */
export interface HumanInputObservation {
  readonly kind: "click" | "typing";
  /** Viewport CSS pixels of a click. */
  readonly x?: number;
  readonly y?: number;
}

export interface PageCapture extends BrowserCaptureDescriptor {
  readonly rasterScale: number;
}

export interface PageCapturePort {
  /** Null while bounds/metrics are pending or the owner is terminal. */
  read(): PageCapture | null;
  subscribe(listener: () => void): () => void;
}

/** A privacy-checked, size-bounded JPEG preview captured directly by the browser engine. */
export interface PagePreviewCapture {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly url: string;
}

export interface PageMediaConfig {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly deviceScaleFactor: number;
  readonly geometryRevision: number;
  readonly captureRevision?: number;
  readonly crop?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

export interface PageMediaStartRequest {
  readonly stream: number;
  readonly epoch: number;
  readonly maxLongSide: number;
  readonly maxBitrateBps: number;
  readonly maxFps: number;
  readonly config: PageMediaConfig;
  readonly onEnded: (reason: string) => void;
  /**
   * Whether viewers are owed a picture of the page as it is now. A session starts owing its
   * first. It owes one again when a geometry change outdates the picture it keeps, or a keyframe
   * is asked for while it keeps none it can use, and stops once it sent one. The `TabStream`
   * escalates while one is owed.
   */
  readonly onPicture: (owed: boolean) => void;
}

export interface PageMediaSession {
  updateConfig(epoch: number, config: PageMediaConfig): void;
  /** Asks the page to paint now: it settles its placement first when it has none. */
  nudge(): void;
  /** A JPEG of the page as it is now, from `captureViewport`, to keep and send as a keyframe. */
  pushStill(jpeg: Uint8Array): void;
  close(): Promise<void>;
}

/** Direct Worker-encoded binary media capture port (Electron). */
export interface PageMediaPort {
  start(request: PageMediaStartRequest): Promise<PageMediaSession>;
  /** Live visual viewport pinch-zoom scale factor for accurate pointer coordinate mapping. */
  readPageScale?(): number;
}

/**
 * A page's navigations as its browser side sees them. Chromium reports a commit to the page's own
 * session (Page.frameNavigated) before its browser side takes commands for that document ("Not
 * attached to an active page"), and a tab opened with an address takes none until its first
 * document commits there.
 */
export interface PageNavigationPort {
  read(): {
    /** Navigations it finished since the page opened: after each, its document takes commands. */
    readonly finished: number;
    /** A main-frame navigation to another document started and has not ended. */
    readonly pending: boolean;
    /** The document it last finished is the blank one a page opens with, or there is none yet. */
    readonly blankDocument: boolean;
  };
  /** Called after each change. */
  subscribe(listener: () => void): () => void;
}

export type KeepAwakeReason =
  | "upload"
  | "post"
  | "download"
  | "media"
  | "fullscreen"
  | "capturing"
  /** TS16: what desktop Chrome's own discarding refuses, and a beforeunload handler. */
  | "device"
  | "picture-in-picture"
  | "recently-audible"
  | "pdf"
  | "notifications"
  | "form"
  | "beforeunload"
  /** V1: a protection could not be read; not known is not unprotected. */
  | "unknown"
  /** The tab-lifecycle helper is still being looked for after launch. */
  | "tab-helper";

/** A renderer after its page ended: gone, still serving other pages, or still running alone. */
export type RendererExit = "exited" | "shared" | "running";

/** What told the engine its native page is gone: the page's own end, or its whole context ending. */
export type PageGoneCause = "page" | "context";

/** Why a renderer went away while its page stayed: a crash or kill, or an orderly exit. */
export type RendererGoneCause = "crashed" | "exited";

export class BrowserPaintTimeoutError extends Error {
  constructor(message = "Browser paint wait timed out.") {
    super(message);
  }
}

/** Placement lost the frame or renderer it was fencing and can reconcile again. */
export class BrowserPlacementRetryError extends Error {}

export function isBrowserPlacementRetry(error: unknown): boolean {
  return (
    error instanceof BrowserPaintTimeoutError ||
    error instanceof BrowserPlacementRetryError ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export type NativeSurfaceNavigationResult = {
  readonly frameId?: string;
  readonly loaderId?: string;
  readonly errorText?: string;
  readonly isDownload?: boolean;
};

export interface NativeNavigationState {
  readonly attemptId: number;
  readonly pendingUrl: string | null;
  readonly progress: number | null;
  readonly navigationError: BrowserNavigationError | null;
}

export type NativeSurfaceEvent =
  | (NativeNavigationState & {
      readonly type: "frameNavigated";
      readonly url: string;
      readonly loaderId: string;
      readonly unreachableUrl?: string | null;
    })
  | {
      readonly type: "sameDocumentNavigation";
      readonly url: string;
      readonly fragment: boolean;
    }
  | (NativeNavigationState & { readonly type: "loadingChanged"; readonly loading: boolean })
  | { readonly type: "titleChanged"; readonly href: string; readonly title: string }
  | {
      readonly type: "dialogOpening";
      readonly dialog: {
        readonly type: "alert" | "beforeunload" | "confirm" | "prompt";
        readonly message: string;
        readonly defaultPrompt?: string;
      };
    }
  | { readonly type: "dialogClosed" };

export interface NativeFaviconObserver {
  refresh(documentId: string, url: string): void;
  dialog(open: boolean): void;
  close(): Promise<void>;
}

/**
 * Native browser lifecycle/navigation/title/favicon/dialog bridge (Electron).
 * Lets the surface ledger and controller drive human browsing with zero CDP
 * debugger attached and zero `Runtime.enable`.
 */
export interface NativeBrowserSurface {
  currentDocument(): NativeNavigationState & {
    readonly url: string;
    readonly loaderId: string;
    readonly unreachableUrl: string | null;
    readonly title: string;
    readonly loading: boolean;
  };
  navigate(url: string): Promise<NativeSurfaceNavigationResult>;
  reload(ignoreCache?: boolean): Promise<void>;
  stopLoading(): Promise<void>;
  goBack(): Promise<boolean>;
  goForward(): Promise<boolean>;
  history(): BrowserTabHistory | undefined;
  goToHistory(index: number): Promise<boolean>;
  handleDialog(accept: boolean, promptText?: string): Promise<void>;
  onEvent(listener: (event: NativeSurfaceEvent) => void): () => void;
  observeFavicon(publish: (favicon: string | null) => void): NativeFaviconObserver;
  watchScriptTargets?(
    watcher: (target: { readonly x: number; readonly y: number; readonly scale: number }) => void,
  ): () => void;
}

/**
 * Native isolated-world editing/autofill/save transport across main frame and
 * cross-origin subframes (Electron sandboxed preload IPC). Avoids CDP
 * `Runtime.enable`, `Runtime.addBinding`, and `Target.setAutoAttach`.
 */
export interface NativeEditingTransport {
  start(options: {
    readonly personFill: boolean;
    readonly personSave: boolean;
    readonly initialRemote: boolean;
    readonly onEvent: (frameId: string, contextId: number, payload: string) => void;
    readonly onFrameNavigated: (frameId: string) => void;
    readonly onFrameDestroyed: (frameId: string, contextId: number) => void;
  }): Promise<void>;
  setRemote(enabled: boolean): void;
  refresh(): void;
  callFrame<Result = unknown>(
    frameId: string,
    contextId: number,
    method: string,
    args?: readonly unknown[],
  ): Promise<Result | null>;
  allFrames(): readonly { readonly frameId: string; readonly contextId: number }[];
  frameOrigin(frameId: string): Promise<string | null>;
  mapCaret(
    frameId: string,
    caret: { readonly x: number; readonly y: number; readonly height: number } | null,
  ): Promise<{ readonly x: number; readonly y: number; readonly height: number } | null>;
  close(): Promise<void>;
}

/** Engine operations never own native focus; active-surface selection belongs to the ledger. */
export interface BrowserPage {
  /** A desktop tab that was already navigating before this session attached. */
  readonly localTab?:
    | {
        readonly id: BrowserSurfaceId;
        admitted(sessionId: BrowserSessionId): void;
        /** Give ownership back to the desktop when only the relay session ends. */
        release(): void;
      }
    | undefined;
  /** Direct Worker-encoded binary media capture port (Electron v2 media plane). */
  readonly media?: PageMediaPort | undefined;
  /** Native surface bridge for engines that expose lifecycle, titles, favicons and dialogs without CDP. */
  readonly nativeSurface?: NativeBrowserSurface;
  /** Native isolated-world editing transport (main frame + OOPIFs) without CDP `Runtime.enable`. */
  readonly nativeEditing?: NativeEditingTransport;
  /** Reads opaque restore state without closing or changing the page. Null refuses this document. */
  captureRestore?(): Promise<unknown | null>;
  keepAwake?(): KeepAwakeReason | null | Promise<KeepAwakeReason | null>;
  /** Synchronous in-flight transfer reasons safe to inspect even while the page is frozen. */

  hasOpenerAccess?(): boolean | Promise<boolean>;
  readonly cursor?: import("./cursor-hints.js").NativePageCursor;
  readonly capture?: PageCapturePort;
  /** An engine without it is taken to accept commands for a document once it commits. */
  readonly navigations?: PageNavigationPort;
  /**
   * Observes compositing after geometry acknowledgement, outside its lock.
   * Electron cannot identify the metrics revision of those pixels: an already
   * composed frame of this page can satisfy it. Cancellation and timeout reject
   * the wait without waiting on the renderer.
   */
  settleRendering?(signal?: AbortSignal): Promise<void>;
  /**
   * Gives the page the ledger's geometry. An engine without it has the ledger
   * apply the person's size as device emulation.
   */
  applyGeometry?(geometry: PageGeometry, deferPlacement?: boolean): Promise<void>;
  /**
   * One look at the page: an image whose pixel (x, y) is where an input at
   * (x, y) lands. Looking never changes the page. An engine may demand
   * rendering and transform the returned pixels, but must leave native bounds,
   * layout, emulation, scroll, focus and selection alone. That rules out
   * `Page.captureScreenshot` with a clip, or on a channel holding emulation:
   * Chromium then resizes the view for the capture and a person watches it shrink.
   */
  captureViewport(request: ViewportCaptureRequest, signal?: AbortSignal): Promise<ViewportCapture>;
  /**
   * Optional debugger-free, multi-frame privacy-checked preview capture for native engines
   * (such as Electron). Returns `null` if the page is not previewable, sensitive, or not yet painted.
   */
  capturePreview?(options?: {
    readonly signal?: AbortSignal;
    readonly expectedUrl?: string;
  }): Promise<PagePreviewCapture | null>;
  /** Native placement uses the ledger's size holder, serialization and input release barrier. */
  bindGeometry?(
    serialize: (operation: () => Promise<void>) => Promise<void>,
    beforeResize: () => Promise<void>,
    sizeHolder?: () => string | null,
  ): () => void;
  /** Invalidates and reconciles a native surface without changing ledger geometry. */
  invalidateSurface?(): Promise<void>;
  /** Input a person gave a natively shown page directly; agent and viewer input never appear here. */
  /** Trusted input delivered to a native view, after application shortcut interception. */
  observePasskeyInput?(listener: () => void): () => void;
  observeHumanInput?(listener: (observation: HumanInputObservation) => void): () => void;
  /** Whether the pointer that last moved over this page is its own window's, not one sent to it. */
  ownPointerHovers?(): boolean;
  /** Opened behind its opener, as a ⌘-click opens a tab: nobody asked to look at it yet. */
  readonly openedInBackground?: boolean;
  /** A wake could not bring its tab back: a fresh page the ledger navigates to the tab's address. */
  readonly openedFresh?: boolean;
  /**
   * False when this page's sleep cannot keep the tab as itself (no tab helper: it sleeps by
   * closing and wakes at its address), so nothing of it is kept in a lineage while it sleeps.
   */
  sleepsAsItself?(): boolean;
  /**
   * V1: freezes the page so nothing in it can change while its protections are read for a sleep;
   * the answer thaws it again when the sleep does not go ahead.
   */
  freeze?(): Promise<() => Promise<void>>;
  agentCdp(): Promise<CdpSession>;
  cdp(): Promise<CdpSession>;
  /** Before fencing a person's close, let the current document cancel it. */
  requestHumanClose?(): Promise<boolean>;
  /** Asks the engine to end the page. Settling proves nothing; `onClose` does. */
  close(options?: { readonly reason?: PageEndReason }): Promise<void>;
  /** True only once the engine confirms the native page gone, never while a close is under way. */
  isClosed(): boolean;
  offClose(listener: (cause?: PageGoneCause) => void): void;
  offMetadataChanged(listener: () => void): void;
  /** The engine's one confirmation that the native page is gone. */
  onClose(listener: (cause?: PageGoneCause) => void): void;
  /** The renderer went away; the page stays until it is closed. Returns the unsubscribe. */
  onRendererGone?(listener: (cause: RendererGoneCause) => void): () => void;
  /** After the page is gone: what became of the renderer it last used, null when unknown. */
  rendererExit?(): RendererExit | null;
  onMetadataChanged(listener: () => void): void;
  opener(): Promise<BrowserPage | null>;
  targetId(): Promise<string>;
  title(): Promise<string>;
  /** Synchronous native back/forward availability when the engine exposes it without a CDP round-trip. */
  navigationState?(): { readonly canGoBack: boolean; readonly canGoForward: boolean };
  url(): string;
}

export interface BrowserContext {
  /** False after whole-context/browser teardown; page closes alone keep it connected. */
  isConnected?(): boolean;
  /**
   * Null when its tabs may sleep now; otherwise a promise that settles when they may (a native
   * browser's look for its tab helper, after launch).
   */
  sleepReady?(): Promise<void> | null;
  /**
   * Restore precedes any load; other new pages submit their initial blank
   * document. `own` receives the page synchronously as soon as its handle
   * exists, before any later step can fail.
   */
  createPage(options?: {
    /** Host-authorized identity for a new tab in an existing session. */
    readonly surfaceId?: BrowserSurfaceId | undefined;
    readonly restore?: unknown;
    readonly own?: (page: BrowserPage) => void;
    /** Aborted when the creation that asked is abandoned: a wake for it stops where it checks. */
    readonly signal?: AbortSignal;
  }): Promise<BrowserPage>;
  /**
   * Releases engine-held resources for a sleeping tab that will not be woken.
   * Returns true only when the tab is confirmed gone from the browser.
   */
  releaseRestore?(restore: unknown): Promise<boolean> | boolean;
  /**
   * Set by the runtime where it reads memory pressure: awaited before `createPage` makes a page,
   * so a burst of opens sheds sleeping-eligible tabs first. It never rejects. What it returns is
   * called once the page exists or its creation failed: over the threshold, opens go one at a
   * time (TS13).
   */
  beforeCreatePage?: ((signal?: AbortSignal) => Promise<() => void>) | undefined;
  /**
   * The one handoff of native pages to the runtime: called synchronously as
   * each page handle comes to exist, before any asynchronous work, with the
   * page whose script opened it. Pages that already exist are handed off at
   * subscription. `inferred` is true only when the opener was deduced without
   * engine-confirmed target parentage (so multi-session ownership fails closed).
   * Returns the unsubscribe.
   */
  handOff(
    listener: (page: BrowserPage, opener: BrowserPage | null, inferred?: boolean) => void,
  ): () => void;
  /**
   * One page of this context opened another, said by target as the new one is created. Its page
   * can arrive much later (a slow site's, after its opener has closed). Only a page born here is
   * said: one taken in from elsewhere, such as a desktop tab, was opened by no page of this
   * context, whatever its target names as its opener. Returns the unsubscribe.
   */
  onPopup(listener: (targetId: string, openerId: string) => void): () => void;
  offPage(listener: (page: BrowserPage) => void): void;
  onPage(listener: (page: BrowserPage) => void): void;
  pages(): BrowserPage[];
}

/**
 * Names the storage partition a launched browser owns. Profile identities share
 * one partition per profile; a fresh identity gets its own per session. The two
 * namespaces are disjoint by construction, so a fresh partition can never
 * collide with a profile partition.
 */
export type BrowserPartitionKey = `profile:${string}` | `session:${string}`;

export type BrowserLaunchStorage =
  { kind: "guest" } | { kind: "local"; binding: LocalProfileBinding; directory: string };

export interface BrowserLaunchRequest {
  remainingBudgetMs?: number;
  authenticator?: import("../passkeys/authenticator.js").PasskeyAuthenticator;
  initialViewport: Viewport;
  partitionKey: BrowserPartitionKey;
  sessionId?: BrowserSessionId;
  storage: BrowserLaunchStorage;
}

/** One clipboard representation as the engine holds it. */
export interface EngineClipboardItem {
  readonly type: string;
  readonly name?: string;
  readonly bytes: Uint8Array;
}

/**
 * The page clipboard of one launched browser, isolated from the clipboard of
 * the machine it runs on. A remote person's copy, cut and paste, and the page
 * writes their input causes, run inside a scope; nothing in a scope ever reads
 * or writes the machine's clipboard, and nothing outside one reaches a person.
 */
export interface EngineClipboard {
  /** Native commands outside a scope would reach the machine clipboard (Electron). */
  readonly machineClipboardShared?: boolean;
  /**
   * Opens the browser's only logical scope, bound to `page`: its native input
   * and asynchronous page writes use exactly `input` (nothing when null).
   * Other pages and desktop writes retain their local clipboard. Scopes never overlap.
   */
  open(
    page: BrowserPage,
    input: readonly EngineClipboardItem[] | null,
  ): Promise<EngineClipboardScope>;
}

export interface EngineClipboardScope {
  /** Ends the scope and empties the page clipboard, returning what the page wrote in it, if anything. */
  close(): Promise<readonly EngineClipboardItem[] | null>;
}

/**
 * Observes page-initiated clipboard writes (such as website Copy buttons) on engines
 * that share the host machine's clipboard and therefore do not expose a full isolated
 * `EngineClipboard`. Must never clear or overwrite the machine's clipboard, and must
 * never publish pre-existing machine clipboard data.
 */
export interface PageClipboardWriter {
  begin(
    page: BrowserPage,
    owner: string,
    publish: (items: readonly EngineClipboardItem[]) => Promise<void>,
  ): Promise<PageClipboardWriteScope>;
}

export interface PageClipboardWriteScope {
  /** Cancels attribution so any subsequent or in-flight write is discarded. */
  invalidate(): void;
  /** Ends observation early and releases timers/listeners. */
  finish(): Promise<void>;
}

export interface LaunchedBrowser {
  /** Restoration completed, independently of permission to serve user pages. */
  profile?: { ready(): Promise<void>; admit(signal?: AbortSignal): Promise<void> };
  cdp: BrowserCdpBackend;
  /** Present on engines that implement the editing contract's clipboard. */
  clipboard?: EngineClipboard;
  /**
   * Read-only observer for page-initiated clipboard writes on engines whose
   * clipboard is shared with the machine (Electron), when `clipboard` is absent.
   */
  clipboardWrites?: PageClipboardWriter;
  close(): Promise<void>;
  context: BrowserContext;
  offClose(listener: () => void): void;
  onClose(listener: () => void): void;
  /**
   * Makes the live context hold exactly `cookies` for `site`, in one cookie
   * write built by `siteCookieReplacementBatch`. Cookies outside the site's
   * scope are untouched. A local profile resolves only once the write, and any
   * session cookies Opensteer keeps for it, are persisted. Nothing is written once
   * `deadline` has aborted.
   */
  replaceSiteCookies(
    site: string,
    cookies: readonly BrowserCookie[],
    deadline: AbortSignal,
  ): Promise<void>;
  /** Reads the live context's raw CDP cookies without modifying or closing anything. */
  readCookies?(deadline: AbortSignal): Promise<readonly unknown[]>;
  /** What sites keep beside cookies, one address at a time; only a profile has it. */
  readonly siteStorage?: SiteStorage | undefined;
}

/** Engine support for profiles stored natively on this computer. */
export interface LocalProfileEngine {
  createFiles(directory: string, binding: LocalProfileBinding, signal: AbortSignal): Promise<void>;
  readonly engine: BrowserEngine;
  /**
   * Gives up the engine's hold on a local profile directory so it can be erased.
   * Electron cannot unload a persistent Session it has created; it reports
   * `retained-until-exit`, and the directory is erased at the next start.
   */
  release(directory: string): Promise<"released" | "retained-until-exit">;
}

export interface BrowserRendererUsage {
  readonly processes: number;
  /** Total resident bytes when every attributed process was measured. */
  readonly bytes: number | null;
  readonly unassignedProcesses?: number;
}

export interface BrowserMemoryPressure {
  readonly usedBytes: number;
  readonly limitBytes: number;
}

export interface BrowserLauncher {
  readonly hostCost?: "process" | "partition";
  /** Deduplicated renderer census for this runtime, including its subframes. */
  rendererUsage?(): BrowserRendererUsage | Promise<BrowserRendererUsage>;
  /** Linux memory-pressure reading (container working set or host MemTotal - MemAvailable). */
  memoryPressure?(): BrowserMemoryPressure | null | Promise<BrowserMemoryPressure | null>;
  /** Completes engine initialization before the runtime advertises placement. */
  prepare?(): Promise<void>;
  /** Cancellation covers acquisition; the shared runtime owns the admitted host's lifetime. */
  launch(request: BrowserLaunchRequest, signal?: AbortSignal): Promise<LaunchedBrowser>;
  /** Present only on engines that implement native local profiles. */
  readonly localProfiles?: LocalProfileEngine;
}

export interface Viewport {
  devicePixelRatio: number;
  height: number;
  width: number;
}
