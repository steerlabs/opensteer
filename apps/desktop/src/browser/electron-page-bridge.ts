import {
  browserHistoryMenuMaxEntries,
  classifyNavigationError,
  type BrowserNavigationError,
  type BrowserTabHistory,
} from "@opensteer/core";
import { BrowserFaviconSchema } from "@opensteer/protocol/browser";
import { createBoundedResponseReader } from "@opensteer/shared/boundedJson";
import type {
  CdpSession,
  NativeBrowserSurface,
  NativeEditingTransport,
  NativeFaviconObserver,
  NativeSurfaceEvent,
  NativeSurfaceNavigationResult,
} from "@opensteer/browser-runtime-core";
import {
  webFrameMain,
  type IpcMain,
  type IpcMainEvent,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { randomUUID } from "node:crypto";
import { z } from "zod";

const faviconByteLimit = 1_024 * 1_024;
const faviconFetchTimeoutMs = 1_500;
const defaultRpcTimeoutMs = 2_000;

const planSchema = z.object({ key: z.string().max(64), count: z.number().int().min(0).max(9) });
const faviconReadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("icon"), icon: BrowserFaviconSchema }),
  z.object({ kind: z.literal("opaque"), url: z.string().optional() }),
  z.object({ kind: z.literal("miss") }),
]);
const scriptTargetSchema = z.strictObject({
  x: z.number().finite(),
  y: z.number().finite(),
  scale: z.number().finite().positive(),
});
const rectSchema = z.object({ left: z.number().finite(), top: z.number().finite() });
const viewportMetricsSchema = z.object({
  clientWidth: z.number().finite().positive(),
  clientHeight: z.number().finite().positive(),
});

interface PendingRpc {
  readonly frameId: string | null;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface TrackedFrame {
  readonly frame: WebFrameMain;
  readonly contextId: number;
  readonly isMainFrame: boolean;
}

interface EditingHooks {
  readonly personFill: boolean;
  readonly personSave: boolean;
  remote: boolean;
  readonly onEvent: (frameId: string, contextId: number, payload: string) => void;
  readonly onFrameNavigated: (frameId: string) => void;
  readonly onFrameDestroyed: (frameId: string, contextId: number) => void;
}

interface PageBridgeSlot {
  readonly webContents: WebContents;
  readonly frames: Map<string, TrackedFrame>;
  mainFrameId: string | null;
  pageScale: number;
  readonly pendingRpcs: Map<number, PendingRpc>;
  readonly titleListeners: Set<(href: string, title: string) => void>;
  readonly faviconListeners: Set<(event: "changed" | "loaded") => void>;
  readonly scriptTargetWatchers: Set<
    (target: { readonly x: number; readonly y: number; readonly scale: number }) => void
  >;
  readonly onDestroy: Set<() => void>;
  readonly mainFrameWaiters: Set<(ready: boolean) => void>;
  editing: EditingHooks | null;
  handleNativeDialog: ((accept: boolean, promptText?: string) => Promise<boolean>) | null;
  disposeListeners: () => void;
}

export interface PreviewFrameCheckState {
  readonly mainContextId: number;
  readonly frames: ReadonlyMap<string, { readonly contextId: number; readonly url: string }>;
}

const previewFrameConcurrency = 6;

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<boolean>,
): Promise<boolean> {
  if (items.length === 0) return true;
  let index = 0;
  let failed = false;
  const runWorker = async () => {
    while (!failed) {
      const current = index++;
      if (current >= items.length) return;
      const ok = await worker(items[current]!);
      if (!ok) {
        failed = true;
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()));
  return !failed;
}

/**
 * Main-process IPC coordinator for Electron browser pages' isolated preload world.
 * Keeps human browsing 100% debugger-free: titles, favicons, dialogs, editing/autofill,
 * script targets, layout fences, fullscreen exit, and restore reads all travel over
 * Electron's native sandboxed frame IPC instead of CDP `Runtime.enable`.
 */
export class ElectronPageBridge {
  readonly #ipcMain: IpcMain;
  readonly #onClipboardCopyCallback:
    | ((
        webContentsId: number,
        payload: {
          readonly defaultPrevented: boolean;
          readonly text?: string;
          readonly html?: string;
        },
      ) => void)
    | undefined;
  readonly #slots = new Map<number, PageBridgeSlot>();
  #nextRpcId = 1;
  #closed = false;

  readonly #onFrameReady = (
    event: IpcMainEvent,
    payload: { readonly contextId?: unknown; readonly isMainFrame?: unknown },
  ): void => {
    const slot = this.#slots.get(event.sender.id);
    if (!slot || !event.senderFrame || event.senderFrame.isDestroyed()) return;
    const contextId = typeof payload?.contextId === "number" ? payload.contextId : 0;
    if (contextId <= 0) return;
    const frame = event.senderFrame;
    const frameId = frameKey(frame);
    const isMainFrame = payload?.isMainFrame === true || frame === slot.webContents.mainFrame;
    const previous = slot.frames.get(frameId);
    if (previous && previous.contextId !== contextId) {
      this.#rejectPendingForFrame(slot, frameId, "Frame navigated.");
      slot.editing?.onFrameDestroyed(frameId, previous.contextId);
      slot.editing?.onFrameNavigated(frameId);
    }
    slot.frames.set(frameId, { frame, contextId, isMainFrame });
    if (isMainFrame) {
      const previousMainFrameId = slot.mainFrameId;
      slot.mainFrameId = frameId;
      if (
        (previous && previous.contextId !== contextId) ||
        (previousMainFrameId !== null && previousMainFrameId !== frameId)
      ) {
        slot.pageScale = 1;
      }
      if (slot.mainFrameWaiters.size > 0 && this.hasMainFrame(slot.webContents)) {
        for (const resolve of slot.mainFrameWaiters) resolve(true);
      }
      if (slot.scriptTargetWatchers.size > 0)
        this.#safeSend(frame, "opensteer:script-targets", true);
      if (slot.faviconListeners.size > 0) this.#safeSend(frame, "opensteer:favicon-watch", true);
    }
    if (slot.editing) {
      this.#safeSend(frame, "opensteer:editing-start", {
        contextId,
        personFill: slot.editing.personFill,
        personSave: slot.editing.personSave,
        initialRemote: slot.editing.remote,
      });
    }
  };

  readonly #onRpcResult = (
    event: IpcMainEvent,
    payload: {
      readonly requestId?: unknown;
      readonly ok?: unknown;
      readonly value?: unknown;
      readonly error?: unknown;
    },
  ): void => {
    const slot = this.#slots.get(event.sender.id);
    if (!slot || typeof payload?.requestId !== "number") return;
    const pending = slot.pendingRpcs.get(payload.requestId);
    if (!pending) return;
    slot.pendingRpcs.delete(payload.requestId);
    clearTimeout(pending.timer);
    if (payload.ok === true) pending.resolve(payload.value);
    else
      pending.reject(
        new Error(typeof payload.error === "string" ? payload.error : "Preload RPC failed."),
      );
  };

  readonly #onEditingEvent = (
    event: IpcMainEvent,
    payload: { readonly contextId?: unknown; readonly payload?: unknown },
  ): void => {
    const slot = this.#slots.get(event.sender.id);
    if (!slot?.editing || !event.senderFrame || event.senderFrame.isDestroyed()) return;
    if (typeof payload?.contextId !== "number" || typeof payload?.payload !== "string") return;
    const frameId = frameKey(event.senderFrame);
    const tracked = slot.frames.get(frameId);
    if (!tracked || tracked.contextId !== payload.contextId) {
      slot.frames.set(frameId, {
        frame: event.senderFrame,
        contextId: payload.contextId,
        isMainFrame: event.senderFrame === slot.webContents.mainFrame,
      });
    }
    slot.editing.onEvent(frameId, payload.contextId, payload.payload);
  };

  readonly #onPageTitle = (
    event: IpcMainEvent,
    payload: { readonly href?: unknown; readonly title?: unknown },
  ): void => {
    const slot = this.#slots.get(event.sender.id);
    if (!slot) return;
    if (
      event.senderFrame &&
      slot.webContents.mainFrame &&
      event.senderFrame !== slot.webContents.mainFrame
    )
      return;
    if (typeof payload?.href !== "string" || typeof payload?.title !== "string") return;
    for (const listener of slot.titleListeners) listener(payload.href, payload.title);
  };

  readonly #onScriptTarget = (event: IpcMainEvent, payload: unknown): void => {
    const slot = this.#slots.get(event.sender.id);
    if (!slot || slot.scriptTargetWatchers.size === 0) return;
    if (
      event.senderFrame &&
      slot.webContents.mainFrame &&
      event.senderFrame !== slot.webContents.mainFrame
    )
      return;
    const parsed = scriptTargetSchema.safeParse(payload);
    if (!parsed.success) return;
    for (const watcher of slot.scriptTargetWatchers) watcher(parsed.data);
  };

  readonly #onFaviconEvent = (event: IpcMainEvent, payload: { readonly event?: unknown }): void => {
    const slot = this.#slots.get(event.sender.id);
    if (!slot || slot.faviconListeners.size === 0) return;
    if (
      event.senderFrame &&
      slot.webContents.mainFrame &&
      event.senderFrame !== slot.webContents.mainFrame
    )
      return;
    if (payload?.event !== "changed" && payload?.event !== "loaded") return;
    for (const listener of slot.faviconListeners) listener(payload.event);
  };

  readonly #onPageScale = (event: IpcMainEvent, scale: unknown): void => {
    const slot = this.#slots.get(event.sender.id);
    if (!slot) return;
    if (
      event.senderFrame &&
      slot.webContents.mainFrame &&
      event.senderFrame !== slot.webContents.mainFrame
    )
      return;
    if (typeof scale === "number" && Number.isFinite(scale) && scale > 0) {
      slot.pageScale = scale;
    }
  };

  readonly #onClipboardCopy = (
    event: IpcMainEvent,
    payload:
      | { readonly defaultPrevented?: unknown; readonly text?: unknown; readonly html?: unknown }
      | undefined,
  ): void => {
    const id = event.sender.id;
    if (!this.#slots.has(id)) return;
    if (typeof payload?.defaultPrevented !== "boolean") return;
    if (payload.text !== undefined && typeof payload.text !== "string") return;
    if (payload.html !== undefined && typeof payload.html !== "string") return;
    this.#onClipboardCopyCallback?.(id, {
      defaultPrevented: payload.defaultPrevented,
      ...(payload.text !== undefined ? { text: payload.text } : {}),
      ...(payload.html !== undefined ? { html: payload.html } : {}),
    });
  };

  constructor(
    ipc: IpcMain,
    options?: {
      readonly onClipboardCopy?: (
        webContentsId: number,
        payload: {
          readonly defaultPrevented: boolean;
          readonly text?: string;
          readonly html?: string;
        },
      ) => void;
    },
  ) {
    this.#ipcMain = ipc;
    this.#onClipboardCopyCallback = options?.onClipboardCopy;
    ipc.on("opensteer:frame-ready", this.#onFrameReady);
    ipc.on("opensteer:rpc-result", this.#onRpcResult);
    ipc.on("opensteer:editing-event", this.#onEditingEvent);
    ipc.on("opensteer:page-title", this.#onPageTitle);
    ipc.on("opensteer:script-target", this.#onScriptTarget);
    ipc.on("opensteer:favicon-event", this.#onFaviconEvent);
    ipc.on("opensteer:page-scale", this.#onPageScale);
    ipc.on("opensteer:clipboard-copy", this.#onClipboardCopy);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#ipcMain.off("opensteer:frame-ready", this.#onFrameReady);
    this.#ipcMain.off("opensteer:rpc-result", this.#onRpcResult);
    this.#ipcMain.off("opensteer:editing-event", this.#onEditingEvent);
    this.#ipcMain.off("opensteer:page-title", this.#onPageTitle);
    this.#ipcMain.off("opensteer:script-target", this.#onScriptTarget);
    this.#ipcMain.off("opensteer:favicon-event", this.#onFaviconEvent);
    this.#ipcMain.off("opensteer:page-scale", this.#onPageScale);
    this.#ipcMain.off("opensteer:clipboard-copy", this.#onClipboardCopy);
    for (const slot of this.#slots.values()) this.#disposeSlot(slot);
    this.#slots.clear();
  }

  register(webContents: WebContents): PageBridgeSlot {
    const existing = this.#slots.get(webContents.id);
    if (existing) return existing;
    const slot: PageBridgeSlot = {
      webContents,
      frames: new Map(),
      mainFrameId: null,
      pageScale: 1,
      pendingRpcs: new Map(),
      titleListeners: new Set(),
      faviconListeners: new Set(),
      scriptTargetWatchers: new Set(),
      onDestroy: new Set(),
      mainFrameWaiters: new Set(),
      editing: null,
      handleNativeDialog: null,
      disposeListeners: () => undefined,
    };
    const onRenderProcessGone = () => {
      this.#rejectAllPending(slot, "Renderer process gone.");
      for (const resolve of slot.mainFrameWaiters) resolve(false);
      for (const [frameId, tracked] of slot.frames) {
        slot.editing?.onFrameDestroyed(frameId, tracked.contextId);
      }
      slot.frames.clear();
      slot.mainFrameId = null;
      slot.pageScale = 1;
    };
    const onDestroyed = () => {
      this.#disposeSlot(slot);
      this.#slots.delete(webContents.id);
    };
    webContents.on("render-process-gone", onRenderProcessGone);
    webContents.once("destroyed", onDestroyed);
    slot.disposeListeners = () => {
      if (!webContents.isDestroyed()) {
        webContents.off("render-process-gone", onRenderProcessGone);
        webContents.off("destroyed", onDestroyed);
      }
    };
    this.#slots.set(webContents.id, slot);
    return slot;
  }

  hasMainFrame(webContents: WebContents): boolean {
    const slot = this.#slots.get(webContents.id);
    if (!slot || !slot.mainFrameId || webContents.isDestroyed()) return false;
    const main = webContents.mainFrame;
    if (!main || main.isDestroyed() || frameKey(main) !== slot.mainFrameId) return false;
    const tracked = slot.frames.get(slot.mainFrameId);
    if (!tracked || tracked.frame.isDestroyed()) return false;
    return (
      tracked.frame === main ||
      (tracked.frame.processId === main.processId && tracked.frame.routingId === main.routingId)
    );
  }

  waitForMainFrame(
    webContents: WebContents,
    signal?: AbortSignal,
    timeoutMs = 250,
  ): Promise<boolean> {
    if (this.hasMainFrame(webContents)) return Promise.resolve(true);
    const slot = this.#slots.get(webContents.id);
    if (
      !slot ||
      this.#closed ||
      webContents.isDestroyed() ||
      signal?.aborted ||
      !webContents.mainFrame ||
      webContents.mainFrame.isDestroyed()
    ) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ready: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        slot.mainFrameWaiters.delete(finish);
        resolve(ready);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      slot.mainFrameWaiters.add(finish);
    });
  }

  tryHandleNativeDialog(
    webContents: WebContents,
    accept: boolean,
    promptText?: string,
  ): Promise<boolean> {
    const handler = this.#slots.get(webContents.id)?.handleNativeDialog;
    return handler ? handler(accept, promptText) : Promise.resolve(false);
  }

  pageScale(webContents: WebContents): number {
    return this.#slots.get(webContents.id)?.pageScale ?? 1;
  }

  async layoutFence(webContents: WebContents): Promise<void> {
    await this.#mainRpc(webContents, "layoutFence", [], defaultRpcTimeoutMs);
  }

  async readSessionStorage(
    webContents: WebContents,
  ): Promise<{ origin: string; items: [string, string | null][] } | null> {
    const result = await this.#mainRpc(webContents, "readSessionStorage", [], defaultRpcTimeoutMs);
    return result as { origin: string; items: [string, string | null][] } | null;
  }

  async exitFullscreen(webContents: WebContents): Promise<void> {
    await this.#mainRpc(webContents, "exitFullscreen", [], defaultRpcTimeoutMs);
  }

  createNativeSurface(
    webContents: WebContents,
    options: {
      readonly targetId: () => Promise<string>;
      readonly isPageDomainEnabled: () => boolean;
      readonly cdp: () => Promise<CdpSession>;
      readonly isAllowedUrl: (url: string) => boolean;
      readonly onDialogState?: (dialog: unknown | null) => void;
    },
  ): NativeBrowserSurface & {
    loadInitialUrl(url: string, options?: Electron.LoadURLOptions): Promise<void>;
  } {
    const slot = this.register(webContents);
    const listeners = new Set<(event: NativeSurfaceEvent) => void>();
    const emit = (event: NativeSurfaceEvent) => {
      for (const listener of listeners) listener(event);
    };

    let loaderId: string = randomUUID();
    let attemptId = 0;
    let pending: { id: number; url: string; loader: string } | null = null;
    let progress: number | null = null;
    let navigationError: BrowserNavigationError | null = null;
    let cachedHistory: BrowserTabHistory | undefined;
    let cachedHistoryCount = -1;
    let unreachableUrl: string | null = null;
    let lastUrl = webContents.getURL() || "about:blank";
    let lastTitle: string | undefined;
    let lastTitleHref: string | undefined;
    let loading = false;
    let pendingNativeDialog: {
      readonly callback: (success: boolean, userInput?: string) => void;
      readonly dialog: {
        readonly type: "alert" | "beforeunload" | "confirm" | "prompt";
        readonly message: string;
        readonly defaultPrompt?: string;
      };
    } | null = null;
    let pendingCdpDialog: {
      readonly type: "alert" | "beforeunload" | "confirm" | "prompt";
      readonly message: string;
      readonly defaultPrompt?: string;
    } | null = null;

    // Remove Electron's default OS message-box handler; this surface owns dialogs
    // natively when debugger Page domain is disabled and yields to CDP when enabled.
    webContents.removeAllListeners("-run-dialog");

    const onRunDialog = (
      event: {
        readonly dialogType?: string;
        readonly messageText?: string;
        readonly defaultPromptText?: string;
      },
      callback: (success: boolean, userInput?: string) => void,
    ) => {
      if (options.isPageDomainEnabled()) return;
      const type =
        event.dialogType === "confirm" ||
        event.dialogType === "prompt" ||
        event.dialogType === "beforeunload"
          ? event.dialogType
          : "alert";
      const dialog = {
        type,
        message: typeof event.messageText === "string" ? event.messageText : "",
        ...(typeof event.defaultPromptText === "string"
          ? { defaultPrompt: event.defaultPromptText }
          : {}),
      } as const;
      pendingNativeDialog = { callback, dialog };
      pendingCdpDialog = null;
      options.onDialogState?.(dialog);
      emit({ type: "dialogOpening", dialog });
    };

    const onDebuggerMessage = (_event: unknown, method: string, parameters: unknown) => {
      if (method === "Page.javascriptDialogOpening") {
        const record = asRecord(parameters);
        const rawType = record.type;
        const type =
          rawType === "confirm" || rawType === "prompt" || rawType === "beforeunload"
            ? rawType
            : "alert";
        const dialog = {
          type,
          message: typeof record.message === "string" ? record.message : "",
          ...(typeof record.defaultPrompt === "string"
            ? { defaultPrompt: record.defaultPrompt }
            : {}),
        } as const;
        pendingNativeDialog = null;
        pendingCdpDialog = dialog;
        options.onDialogState?.(parameters);
        emit({ type: "dialogOpening", dialog });
      } else if (method === "Page.javascriptDialogClosed") {
        pendingCdpDialog = null;
        options.onDialogState?.(null);
        emit({ type: "dialogClosed" });
      }
    };

    const invalidateHistory = () => {
      cachedHistory = undefined;
      cachedHistoryCount = -1;
    };
    const state = () => ({
      attemptId,
      progress,
      pendingUrl: pending ? displayUrl(pending.url) : null,
      navigationError,
    });
    const milestone = (next: number | null, changed = false) => {
      if (!changed && (progress === next || (next !== null && (progress ?? 0) >= next))) return;
      progress = next;
      loading = next !== null;
      emit({ type: "loadingChanged", loading, ...state() });
    };
    const begin = (url: string, initialProgress = 0.15) => {
      pending = { id: ++attemptId, url, loader: randomUUID() };
      milestone(initialProgress, true);
      return pending;
    };
    const onStart = (details: Electron.WebContentsDidStartNavigationEventParams) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      if (!pending || !sameAddress(pending.url, details.url)) begin(details.url, 0.25);
      else milestone(0.25);
    };
    const onRedirect = (details: Electron.WebContentsDidRedirectNavigationEventParams) => {
      if (!details.isMainFrame || !pending || pending.url === details.url) return;
      const previousDisplay = displayUrl(pending.url);
      pending.url = details.url;
      if (displayUrl(details.url) !== previousDisplay) milestone(progress, true);
    };
    const onDidNavigate = (_event: unknown, url?: string) => {
      slot.pageScale = 1;
      const nextUrl =
        typeof url === "string" && url.length > 0 ? url : webContents.getURL() || "about:blank";
      if (nextUrl.startsWith("chrome-error:")) return;
      invalidateHistory();
      loaderId = pending?.loader ?? randomUUID();
      if (!pending) ++attemptId;
      pending = null;
      navigationError = null;
      unreachableUrl = null;
      lastUrl = nextUrl;
      lastTitle = undefined;
      lastTitleHref = undefined;
      progress = loading ? Math.max(progress ?? 0, 0.55) : null;
      emit({ type: "frameNavigated", url: nextUrl, loaderId, ...state() });
    };
    const onDidNavigateInPage = (_event: unknown, url?: string, isMainFrame?: boolean) => {
      if (isMainFrame === false) return;
      const nextUrl = url || webContents.getURL() || "about:blank";
      invalidateHistory();
      const fragment = isFragmentOnlyChange(lastUrl, nextUrl);
      lastUrl = nextUrl;
      if (pending && sameAddress(pending.url, nextUrl)) {
        pending = null;
        milestone(null);
      }
      emit({ type: "sameDocumentNavigation", url: nextUrl, fragment });
    };
    const onDidStartLoading = () => milestone(0.15);
    const onDomReady = () => {
      if (loading && !pending) milestone(0.85);
    };
    const onDidStopLoading = () => {
      const hadPending = pending !== null;
      pending = null;
      milestone(null, hadPending && progress === null);
    };
    const fail = (error: BrowserNavigationError) => {
      invalidateHistory();
      loaderId = pending?.loader ?? randomUUID();
      pending = null;
      unreachableUrl = error.failedUrl;
      navigationError = error;
      lastUrl = "chrome-error://chromewebdata/";
      lastTitle = undefined;
      lastTitleHref = undefined;
      progress = null;
      loading = false;
      emit({ type: "frameNavigated", url: lastUrl, loaderId, unreachableUrl, ...state() });
    };
    const onDidFailLoad = (
      _event: unknown,
      errorCode: number,
      errorDescription: string,
      validatedURL: string,
      isMainFrame: boolean,
    ) => {
      if (isMainFrame === false || errorCode === -3 || errorDescription === "ERR_ABORTED") return;
      // did-fail-load may trail a superseding commit. Electron exposes the validated
      // URL here, not the navigation handle. Redirects update the active URL above.
      if (pending ? validatedURL && !sameAddress(pending.url, validatedURL) : attemptId > 0) return;
      if (!pending) ++attemptId;
      const failedUrl = displayUrl(validatedURL || pending?.url || lastUrl);
      fail(
        classifyNavigationError({
          code: errorCode,
          description: errorDescription,
          failedUrl,
          platform: "chromium",
        }),
      );
    };
    const onCrash = () => {
      clearPendingDialog();
      const failedUrl = displayUrl(pending?.url ?? unreachableUrl ?? lastUrl);
      ++attemptId;
      fail(classifyNavigationError({ code: "RENDERER_CRASHED", failedUrl, platform: "chromium" }));
    };
    const load = async (url: string, options?: Electron.LoadURLOptions) => {
      const attempt = begin(url);
      try {
        if (options) await webContents.loadURL(url, options);
        else await webContents.loadURL(url);
        return { loaderId: attempt.loader };
      } catch (error) {
        const { code, errno, message } = asRecord(error);
        const description =
          typeof code === "string" ? code : typeof message === "string" ? message : "";
        const numeric =
          typeof errno === "number" ? errno : typeof code === "number" ? code : undefined;
        const aborted =
          numeric === -3 || code === "-3" || errno === "-3" || /\bERR_ABORTED\b/u.test(description);
        if (pending?.id === attempt.id) {
          if (aborted) onDidStopLoading();
          else
            fail(
              classifyNavigationError({
                code: numeric ?? description,
                description,
                failedUrl: displayUrl(attempt.url),
                platform: "chromium",
              }),
            );
        }
        return { errorText: aborted ? "net::ERR_ABORTED" : description || "ERR_FAILED" };
      }
    };
    const history = (): BrowserTabHistory | undefined => {
      if (webContents.isDestroyed()) return;
      const nav = webContents.navigationHistory;
      if (!nav?.getActiveIndex) return;
      const index = nav.getActiveIndex();
      if (index < 0) return;
      const hasLength = typeof nav.length === "function";
      const count = hasLength ? nav.length() : -1;
      if (
        cachedHistory &&
        cachedHistory.index === index &&
        (!hasLength || cachedHistoryCount === count)
      ) {
        return cachedHistory;
      }
      const all = hasLength ? null : nav.getAllEntries();
      const total = hasLength ? count : all!.length;
      const first = Math.max(
        0,
        Math.min(
          index - Math.floor(browserHistoryMenuMaxEntries / 2),
          total - browserHistoryMenuMaxEntries,
        ),
      );
      const entries = [];
      for (let i = first; i < Math.min(first + browserHistoryMenuMaxEntries, total); i++) {
        const item = all ? all[i] : nav.getEntryAtIndex(i);
        if (!item) continue;
        entries.push({
          index: i,
          title: item.title.slice(0, 1024),
          url: displayUrl(i === index && unreachableUrl ? unreachableUrl : item.url),
        });
      }
      cachedHistoryCount = total;
      return (cachedHistory = { index, entries });
    };

    const emitTitle = (href: string, title: string) => {
      if (lastTitle === title && lastTitleHref === href) return;
      lastTitle = title;
      lastTitleHref = href;
      invalidateHistory();
      emit({ type: "titleChanged", href, title });
    };

    const onPageTitleUpdated = (_event: unknown, title?: string, explicitSet?: boolean) => {
      if (explicitSet === false || typeof title !== "string") return;
      emitTitle(webContents.getURL() || "about:blank", title);
    };

    const onPreloadTitle = (href: string, title: string) => {
      emitTitle(href, title);
    };

    const clearPendingDialog = () => {
      if (!pendingNativeDialog && !pendingCdpDialog) return;
      pendingNativeDialog = null;
      pendingCdpDialog = null;
      options.onDialogState?.(null);
      emit({ type: "dialogClosed" });
    };

    const rawWebContents = webContents as unknown as {
      on(event: string, listener: (...args: never[]) => void): void;
      off(event: string, listener: (...args: never[]) => void): void;
    };
    rawWebContents.on("-run-dialog", onRunDialog as (...args: never[]) => void);
    webContents.debugger.on("message", onDebuggerMessage);
    webContents.on("did-navigate", onDidNavigate);
    webContents.on("did-navigate-in-page", onDidNavigateInPage);
    webContents.on("did-start-loading", onDidStartLoading);
    webContents.on("did-stop-loading", onDidStopLoading);
    webContents.on("did-fail-provisional-load", onDidFailLoad);
    webContents.on("did-fail-load", onDidFailLoad);
    webContents.on("page-title-updated", onPageTitleUpdated);
    webContents.on("render-process-gone", onCrash);
    webContents.on("did-start-navigation", onStart);
    webContents.on("did-redirect-navigation", onRedirect);
    webContents.on("dom-ready", onDomReady);
    slot.titleListeners.add(onPreloadTitle);
    slot.handleNativeDialog = async (accept: boolean, promptText?: string): Promise<boolean> => {
      if (!pendingNativeDialog) return false;
      const { callback } = pendingNativeDialog;
      pendingNativeDialog = null;
      // Electron's -run-dialog callback must be invoked after the event unwinds.
      await Promise.resolve();
      callback(accept, promptText ?? "");
      options.onDialogState?.(null);
      emit({ type: "dialogClosed" });
      return true;
    };
    slot.onDestroy.add(() => {
      slot.handleNativeDialog = null;
      clearPendingDialog();
      slot.titleListeners.delete(onPreloadTitle);
      listeners.clear();
      if (!webContents.isDestroyed()) {
        rawWebContents.off("-run-dialog", onRunDialog as (...args: never[]) => void);
        webContents.debugger.off("message", onDebuggerMessage);
        webContents.off("did-navigate", onDidNavigate);
        webContents.off("did-navigate-in-page", onDidNavigateInPage);
        webContents.off("did-start-loading", onDidStartLoading);
        webContents.off("did-stop-loading", onDidStopLoading);
        webContents.off("did-fail-provisional-load", onDidFailLoad);
        webContents.off("did-fail-load", onDidFailLoad);
        webContents.off("page-title-updated", onPageTitleUpdated);
        webContents.off("render-process-gone", onCrash);
        webContents.off("did-start-navigation", onStart);
        webContents.off("did-redirect-navigation", onRedirect);
        webContents.off("dom-ready", onDomReady);
      }
    });

    return {
      currentDocument: () => ({
        url: lastUrl,
        ...state(),
        loaderId,
        unreachableUrl,
        title: webContents.isDestroyed() ? "" : webContents.getTitle(),
        loading,
      }),
      navigate: async (url: string): Promise<NativeSurfaceNavigationResult> => {
        if (webContents.isDestroyed()) throw new Error("Electron browser page is closed.");
        if (!options.isAllowedUrl(url)) {
          throw new Error("Electron browser navigation scheme is not allowed.");
        }
        const sameDoc = isFragmentOnlyChange(lastUrl, url);
        // Reserve the attempt synchronously so Stop can cancel while the target
        // ID is resolving and an older request can never start after a newer one.
        const [frameId, result] = await Promise.all([options.targetId(), load(url)]);
        return { frameId, ...(sameDoc && !("errorText" in result) ? {} : result) };
      },
      loadInitialUrl: async (url, options) => {
        const result = await load(url, options);
        if ("errorText" in result) throw new Error(result.errorText);
      },
      history,
      goToHistory: async (index) => {
        if (
          !Number.isSafeInteger(index) ||
          !history()?.entries.some((item) => item.index === index)
        )
          return false;
        invalidateHistory();
        webContents.navigationHistory.goToIndex(index);
        return true;
      },
      reload: async (ignoreCache = false) => {
        if (webContents.isDestroyed()) throw new Error("Electron browser page is closed.");
        if (navigationError && options.isAllowedUrl(navigationError.failedUrl)) {
          await load(navigationError.failedUrl);
          return;
        }
        if (ignoreCache && typeof webContents.reloadIgnoringCache === "function")
          webContents.reloadIgnoringCache();
        else if (typeof webContents.reload === "function") webContents.reload();
      },
      stopLoading: async () => {
        if (webContents.isDestroyed()) return;
        if (typeof webContents.stop === "function") webContents.stop();
        onDidStopLoading();
      },
      goBack: async () => {
        if (webContents.isDestroyed()) return false;
        const history = webContents.navigationHistory as
          (Electron.NavigationHistory & { goBack?: () => void }) | undefined;
        if (!history?.canGoBack()) return false;
        if (typeof history.goBack === "function") history.goBack();
        else (webContents as unknown as { goBack?: () => void }).goBack?.();
        return true;
      },
      goForward: async () => {
        if (webContents.isDestroyed()) return false;
        const history = webContents.navigationHistory as
          (Electron.NavigationHistory & { goForward?: () => void }) | undefined;
        if (!history?.canGoForward()) return false;
        if (typeof history.goForward === "function") history.goForward();
        else (webContents as unknown as { goForward?: () => void }).goForward?.();
        return true;
      },
      handleDialog: async (accept: boolean, promptText?: string) => {
        if (slot.handleNativeDialog && (await slot.handleNativeDialog(accept, promptText))) {
          return;
        }
        const cdp = await options.cdp();
        await cdp.send("Page.handleJavaScriptDialog", {
          accept,
          ...(promptText === undefined ? {} : { promptText }),
        });
      },
      onEvent: (listener) => {
        listeners.add(listener);
        const activeDialog = pendingNativeDialog?.dialog ?? pendingCdpDialog;
        if (activeDialog) listener({ type: "dialogOpening", dialog: activeDialog });
        return () => {
          listeners.delete(listener);
        };
      },
      observeFavicon: (publish) => this.#createFaviconObserver(slot, publish),
      watchScriptTargets: (watcher) => {
        const wasEmpty = slot.scriptTargetWatchers.size === 0;
        slot.scriptTargetWatchers.add(watcher);
        if (wasEmpty) this.#sendToMainFrame(slot, "opensteer:script-targets", true);
        return () => {
          slot.scriptTargetWatchers.delete(watcher);
          if (slot.scriptTargetWatchers.size === 0)
            this.#sendToMainFrame(slot, "opensteer:script-targets", false);
        };
      },
    };
  }

  createNativeEditingTransport(
    webContents: WebContents,
    getBounds: () => { readonly width: number; readonly height: number },
  ): NativeEditingTransport {
    const slot = this.register(webContents);
    const onFrameNavigate = (
      _event: unknown,
      _url: string,
      _httpResponseCode: number,
      _httpStatusText: string,
      _isMainFrame: boolean,
      frameProcessId: number,
      frameRoutingId: number,
    ) => {
      const frame =
        typeof webFrameMain?.fromId === "function"
          ? webFrameMain.fromId(frameProcessId, frameRoutingId)
          : null;
      if (frame && !frame.isDestroyed()) {
        const key = frameKey(frame);
        this.#rejectPendingForFrame(slot, key, "Frame navigated.");
        slot.editing?.onFrameNavigated(key);
      }
      this.#pruneDestroyedFrames(slot);
    };
    let listening = false;
    const stopListening = () => {
      if (!listening) return;
      listening = false;
      if (!webContents.isDestroyed()) webContents.off("did-frame-navigate", onFrameNavigate);
    };
    slot.onDestroy.add(stopListening);

    return {
      start: async (options) => {
        if (webContents.isDestroyed()) return;
        if (!listening) {
          listening = true;
          webContents.on("did-frame-navigate", onFrameNavigate);
        }
        slot.editing = {
          personFill: options.personFill,
          personSave: options.personSave,
          remote: options.initialRemote,
          onEvent: options.onEvent,
          onFrameNavigated: options.onFrameNavigated,
          onFrameDestroyed: options.onFrameDestroyed,
        };
        this.#pruneDestroyedFrames(slot);
        for (const tracked of slot.frames.values()) {
          this.#safeSend(tracked.frame, "opensteer:editing-start", {
            contextId: tracked.contextId,
            personFill: options.personFill,
            personSave: options.personSave,
            initialRemote: options.initialRemote,
          });
        }
        // Also nudge any existing frames that haven't announced ready yet (e.g.
        // frames created before register or without a frame-ready yet).
        const main = webContents.mainFrame;
        if (main && !main.isDestroyed() && Array.isArray(main.framesInSubtree)) {
          for (const frame of main.framesInSubtree) {
            if (frame.isDestroyed()) continue;
            if (!slot.frames.has(frameKey(frame))) {
              this.#safeSend(frame, "opensteer:editing-start", {
                personFill: options.personFill,
                personSave: options.personSave,
                initialRemote: options.initialRemote,
              });
            }
          }
        }
      },
      setRemote: (enabled) => {
        if (!slot.editing) return;
        slot.editing.remote = enabled;
        for (const tracked of slot.frames.values()) {
          void this.#frameRpc(
            slot,
            tracked.frame,
            frameKey(tracked.frame),
            "opensteer:editing-rpc",
            "setRemote",
            [enabled],
            tracked.contextId,
            1_000,
          ).catch(() => undefined);
        }
      },
      refresh: () => {
        for (const tracked of slot.frames.values()) {
          void this.#frameRpc(
            slot,
            tracked.frame,
            frameKey(tracked.frame),
            "opensteer:editing-rpc",
            "publish",
            [],
            tracked.contextId,
            1_000,
          ).catch(() => undefined);
        }
      },
      callFrame: async <Result = unknown>(
        frameId: string,
        contextId: number,
        method: string,
        args: readonly unknown[] = [],
      ): Promise<Result | null> => {
        const tracked = slot.frames.get(frameId);
        if (!tracked || tracked.contextId !== contextId || tracked.frame.isDestroyed()) return null;
        try {
          return (await this.#frameRpc(
            slot,
            tracked.frame,
            frameId,
            "opensteer:editing-rpc",
            method,
            args,
            contextId,
            1_500,
          )) as Result | null;
        } catch {
          return null;
        }
      },
      allFrames: () => {
        this.#pruneDestroyedFrames(slot);
        return [...slot.frames.entries()].map(([frameId, tracked]) => ({
          frameId,
          contextId: tracked.contextId,
        }));
      },
      frameOrigin: async (frameId: string) => {
        const frame = this.#findFrame(slot, frameId);
        if (!frame || frame.isDestroyed()) return null;
        const origin = frame.origin;
        return typeof origin === "string" && origin.length > 0 && origin !== "null" ? origin : null;
      },
      mapCaret: async (frameId, caret) => {
        if (!caret) return null;
        const frame = this.#findFrame(slot, frameId);
        const main = webContents.mainFrame;
        if (!frame || frame.isDestroyed() || !main || main.isDestroyed()) return null;
        let x = caret.x;
        let y = caret.y;
        let current: WebFrameMain | null = frame;
        while (current && current !== main && current.parent && !current.parent.isDestroyed()) {
          const parent: WebFrameMain = current.parent;
          const siblings = Array.isArray(parent.frames) ? parent.frames : [];
          const index = siblings.indexOf(current);
          const rectRaw = await this.#frameRpc(
            slot,
            parent,
            frameKey(parent),
            "opensteer:editing-rpc",
            "childFrameRect",
            [{ url: current.url, name: current.name, index }],
            undefined,
            1_000,
          ).catch(() => null);
          const rect = rectSchema.safeParse(rectRaw);
          if (!rect.success) return null;
          x += rect.data.left;
          y += rect.data.top;
          current = parent;
        }
        const metricsRaw = await this.#frameRpc(
          slot,
          main,
          frameKey(main),
          "opensteer:editing-rpc",
          "viewportMetrics",
          [],
          undefined,
          1_000,
        ).catch(() => null);
        const parsedMetrics = viewportMetricsSchema.safeParse(metricsRaw);
        let clientWidth: number;
        let clientHeight: number;
        if (parsedMetrics.success) {
          clientWidth = parsedMetrics.data.clientWidth;
          clientHeight = parsedMetrics.data.clientHeight;
        } else {
          const bounds = getBounds();
          const zoom =
            typeof webContents.getZoomFactor === "function" ? webContents.getZoomFactor() || 1 : 1;
          clientWidth = bounds.width / zoom;
          clientHeight = bounds.height / zoom;
        }
        if (!(clientWidth > 0 && clientHeight > 0)) return null;
        const clamp = (value: number) => Math.max(0, Math.min(1, value));
        return {
          x: clamp(x / clientWidth),
          y: clamp(y / clientHeight),
          height: clamp(caret.height / clientHeight),
        };
      },
      close: async () => {
        stopListening();
        slot.editing = null;
        const stops = [...slot.frames.entries()].map(([frameId, tracked]) =>
          this.#frameRpc(
            slot,
            tracked.frame,
            frameId,
            "opensteer:editing-rpc",
            "stop",
            [],
            tracked.contextId,
            250,
          ).catch(() => undefined),
        );
        await Promise.allSettled(stops);
      },
    };
  }

  #createFaviconObserver(
    slot: PageBridgeSlot,
    publish: (favicon: string | null) => void,
  ): NativeFaviconObserver {
    let documentId: string | null = null;
    let documentUrl = "about:blank";
    let closed = false;
    let dialogOpen = false;
    let dirty = false;
    let force = false;
    let running: Promise<void> | null = null;
    let revision = 0;
    let lastKey: string | null = null;
    let attemptKey: string | null = null;
    let attempts = 0;
    let retryAfter = 0;
    let nextRead = 0;
    let wake: ReturnType<typeof setTimeout> | null = null;
    let fetchAbort: AbortController | null = null;

    const clearWake = () => {
      if (wake) clearTimeout(wake);
      wake = null;
    };

    const pump = () => {
      if (running || closed || dialogOpen || !dirty) return;
      const delay = nextRead - Date.now();
      if (delay > 0) {
        wake ??= setTimeout(() => {
          wake = null;
          pump();
        }, delay);
        return;
      }
      running = drain()
        .catch(() => undefined)
        .finally(() => {
          running = null;
          pump();
        });
    };

    const onFaviconEvent = (event: "changed" | "loaded") => {
      if (closed || !documentId) return;
      if (event === "changed") {
        revision++;
        fetchAbort?.abort();
        lastKey = attemptKey = null;
        attempts = 0;
        clearWake();
        nextRead = 0;
        force = true;
      } else if (event === "loaded") {
        attemptKey = null;
        force = true;
      }
      dirty = true;
      pump();
    };

    const wasEmpty = slot.faviconListeners.size === 0;
    slot.faviconListeners.add(onFaviconEvent);
    if (wasEmpty) this.#sendToMainFrame(slot, "opensteer:favicon-watch", true);

    const readOpaqueInMain = async (url: string, myRevision: number): Promise<string | null> => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return null;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      const session = slot.webContents.session as
        (Electron.Session & { fetch?: typeof fetch }) | undefined;
      if (typeof session?.fetch !== "function") return null;
      fetchAbort?.abort();
      const controller = new AbortController();
      fetchAbort = controller;
      const timer = setTimeout(() => controller.abort(), faviconFetchTimeoutMs);
      try {
        const response = await session.fetch(parsed.href, {
          credentials: "include",
          signal: controller.signal,
        });
        if (!response.ok || !response.body || closed || myRevision !== revision) return null;
        const contentType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim();
        if (contentType && /^(text\/html|application\/json|text\/plain)$/i.test(contentType))
          return null;
        const { readBoundedResponse } = createBoundedResponseReader();
        const bytes = await readBoundedResponse(response, {
          maximumBytes: faviconByteLimit,
          signal: controller.signal,
        });
        if (closed || myRevision !== revision || bytes.byteLength === 0) return null;
        const buffer = Buffer.from(bytes);
        const svg =
          /^image\/svg\+xml$/i.test(contentType) ||
          /^\s*(?:<\?xml[^>]*>\s*|<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(buffer.toString("utf8"));
        const mime = svg ? "image/svg+xml" : contentType || "image/png";
        const dataUrl = `data:${mime};base64,${buffer.toString("base64")}`;
        const normalized = await this.#mainRpc(
          slot.webContents,
          "faviconNormalize",
          [dataUrl],
          2_000,
        ).catch(() => null);
        const valid = BrowserFaviconSchema.safeParse(normalized);
        return valid.success ? valid.data : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        if (fetchAbort === controller) fetchAbort = null;
      }
    };

    const drain = async (): Promise<void> => {
      while (!closed && !dialogOpen && dirty) {
        dirty = false;
        const forced = force;
        force = false;
        if (!documentId || !isWebDocumentUrl(documentUrl)) {
          publish(null);
          return;
        }
        if (!this.hasMainFrame(slot.webContents)) return;
        const myRevision = revision;
        const planRaw = await this.#mainRpc(slot.webContents, "faviconPlan", [], 1_500).catch(
          () => null,
        );
        if (closed || dialogOpen || myRevision !== revision) return;
        const parsedPlan = planSchema.safeParse(planRaw);
        if (!parsedPlan.success) return;
        const { key, count } = parsedPlan.data;
        if (count === 0) return;
        if (!forced && (key === lastKey || (key === attemptKey && attempts >= 3))) return;
        if (key !== attemptKey) {
          attemptKey = key;
          attempts = 0;
        }
        attempts++;
        nextRead = Date.now() + 200;
        let icon: string | null = null;
        for (let index = 0; index < count; index++) {
          if (closed || dialogOpen || myRevision !== revision) return;
          const raw = await this.#mainRpc(slot.webContents, "faviconRead", [index], 2_000).catch(
            () => null,
          );
          if (closed || dialogOpen || myRevision !== revision) return;
          const result = faviconReadSchema.safeParse(raw);
          if (!result.success) continue;
          if (result.data.kind === "icon") {
            icon = result.data.icon;
            break;
          }
          if (result.data.kind === "opaque" && result.data.url) {
            const fetched = await readOpaqueInMain(result.data.url, myRevision);
            if (fetched) {
              icon = fetched;
              break;
            }
          }
        }
        if (closed || dialogOpen || myRevision !== revision) return;
        if (icon) {
          lastKey = key;
          retryAfter = 0;
          publish(icon);
        } else if (attempts < 3) {
          retryAfter = Date.now() + 2_000;
          wake ??= setTimeout(() => {
            wake = null;
            if (!closed && !dialogOpen) {
              dirty = true;
              pump();
            }
          }, 2_000);
        } else {
          publish(null);
        }
      }
    };

    return {
      refresh: (id, url) => {
        if (closed) return;
        if (documentId !== id) {
          revision++;
          fetchAbort?.abort();
          documentId = id;
          documentUrl = url;
          lastKey = attemptKey = null;
          attempts = 0;
          retryAfter = 0;
          nextRead = 0;
          clearWake();
        } else {
          documentUrl = url;
          if (retryAfter && Date.now() >= retryAfter) {
            attemptKey = null;
            force = true;
            retryAfter = 0;
          }
        }
        dirty = true;
        pump();
      },
      dialog: (open) => {
        dialogOpen = open;
        if (!open) {
          if (retryAfter) attemptKey = null;
          dirty = force = true;
          pump();
        }
      },
      close: async () => {
        if (closed) return;
        closed = true;
        revision++;
        clearWake();
        fetchAbort?.abort();
        slot.faviconListeners.delete(onFaviconEvent);
        if (slot.faviconListeners.size === 0 && this.hasMainFrame(slot.webContents)) {
          await this.#mainRpc(slot.webContents, "faviconStop", [], 250).catch(() => undefined);
        }
      },
    };
  }

  /**
   * Debugger-free multi-frame privacy check for tab previews across the main frame and all
   * subframes/OOPIFs in `webContents.mainFrame.framesInSubtree`.
   *
   * - When `before === true`: returns a map of verified child `frameId -> contextId` (empty on the
   *   fast path when no visible cross-origin iframes exist), or `null` to fail closed.
   * - When `before === false`: re-verifies the exact same frames and fails closed if any frame
   *   became sensitive, received focus, navigated, or gained an unverified cross-origin child.
   */
  async checkPreviewAllowed(
    webContents: WebContents,
    token: string,
    before: boolean,
    timeoutMs: number,
    options?: {
      readonly previous?: PreviewFrameCheckState;
      readonly signal?: AbortSignal;
      readonly deadlineMs?: number;
    },
  ): Promise<PreviewFrameCheckState | null> {
    const slot = this.#slots.get(webContents.id);
    if (!slot || webContents.isDestroyed()) return null;
    const signal = options?.signal;
    const deadlineMs = options?.deadlineMs ?? Date.now() + timeoutMs;
    const remainingMs = () => deadlineMs - Date.now();
    if (signal?.aborted || remainingMs() <= 0) return null;
    this.#pruneDestroyedFrames(slot);
    const main = webContents.mainFrame;
    if (!main || main.isDestroyed() || !this.hasMainFrame(webContents)) return null;
    const mainId = frameKey(main);
    const mainTracked = slot.frames.get(mainId);
    if (!mainTracked || mainTracked.frame.isDestroyed()) return null;
    const phase = before ? "before" : "after";
    const evalOne = async (
      frame: WebFrameMain,
      frameId: string,
      contextId: number,
    ): Promise<boolean | "cross-origin"> => {
      const budget = remainingMs();
      if (signal?.aborted || budget <= 0) return false;
      try {
        const result = await this.#frameRpc(
          slot,
          frame,
          frameId,
          "opensteer:editing-rpc",
          "previewAllowed",
          [token, phase, Math.max(1, budget)],
          contextId,
          Math.min(budget, 1_500),
          signal,
        );
        return result === true || result === "cross-origin" ? result : false;
      } catch {
        return false;
      }
    };
    const cleanupFrames = (
      targets: readonly { readonly frame: WebFrameMain; readonly contextId: number }[],
    ) => {
      for (const target of targets) {
        if (target.frame.isDestroyed() || typeof target.frame.send !== "function") continue;
        this.#safeSend(target.frame, "opensteer:editing-rpc", {
          requestId: 0,
          contextId: target.contextId,
          method: "previewAllowed",
          args: [token, "cleanup", 0],
        });
      }
    };

    const previous = options?.previous;
    if (!before && (!previous || mainTracked.contextId !== previous.mainContextId)) {
      if (previous) this.releasePreviewGuard(webContents, token, previous);
      return null;
    }

    const mainVerdict = await evalOne(mainTracked.frame, mainId, mainTracked.contextId);
    if (mainVerdict === false) {
      if (!before && previous) this.releasePreviewGuard(webContents, token, previous);
      return null;
    }

    if (before) {
      const installed: { readonly frame: WebFrameMain; readonly contextId: number }[] = [
        { frame: mainTracked.frame, contextId: mainTracked.contextId },
      ];
      const failBefore = (): null => {
        cleanupFrames(installed);
        return null;
      };
      if (mainVerdict === true) {
        return { mainContextId: mainTracked.contextId, frames: new Map() };
      }
      const subtree = Array.isArray(main.framesInSubtree) ? main.framesInSubtree : [];
      if (subtree.length > 65) return failBefore();
      const verifiedOrCovered = new Set<string>([mainId]);
      const toInspect: {
        readonly frameId: string;
        readonly tracked: TrackedFrame;
        readonly url: string;
      }[] = [];
      for (const frame of subtree) {
        if (frame === main || frame.isDestroyed()) continue;
        const frameId = frameKey(frame);
        const tracked = slot.frames.get(frameId);
        if (tracked && !tracked.frame.isDestroyed()) {
          toInspect.push({
            frameId,
            tracked,
            url: typeof frame.url === "string" ? frame.url : "",
          });
          verifiedOrCovered.add(frameId);
          continue;
        }
        const parent = frame.parent;
        const sameOriginCovered =
          typeof frame.origin === "string" &&
          frame.origin.length > 0 &&
          frame.origin !== "null" &&
          parent !== null &&
          !parent.isDestroyed() &&
          frame.origin === parent.origin &&
          verifiedOrCovered.has(frameKey(parent));
        if (sameOriginCovered) {
          verifiedOrCovered.add(frameId);
          continue;
        }
        // Unverified cross-origin or opaque-origin frame: fail closed.
        return failBefore();
      }
      if (toInspect.length === 0) return failBefore();
      const checked = new Map<string, { readonly contextId: number; readonly url: string }>();
      const allClean = await runBounded(toInspect, previewFrameConcurrency, async (item) => {
        const verdict = await evalOne(item.tracked.frame, item.frameId, item.tracked.contextId);
        if (verdict === false) return false;
        installed.push({ frame: item.tracked.frame, contextId: item.tracked.contextId });
        checked.set(item.frameId, { contextId: item.tracked.contextId, url: item.url });
        return true;
      });
      if (!allClean || signal?.aborted || remainingMs() <= 0) return failBefore();
      return { mainContextId: mainTracked.contextId, frames: checked };
    }

    const expected = options?.previous?.frames ?? new Map();
    if (expected.size === 0) {
      return mainVerdict === true
        ? { mainContextId: mainTracked.contextId, frames: new Map() }
        : null;
    }
    const subtree = Array.isArray(main.framesInSubtree) ? main.framesInSubtree : [];
    const verifiedOrCovered = new Set<string>([mainId, ...expected.keys()]);
    const currentUrls = new Map<string, string>();
    for (const frame of subtree) {
      if (frame === main || frame.isDestroyed()) continue;
      const frameId = frameKey(frame);
      if (expected.has(frameId)) {
        currentUrls.set(frameId, typeof frame.url === "string" ? frame.url : "");
        continue;
      }
      const parent = frame.parent;
      const sameOriginCovered =
        typeof frame.origin === "string" &&
        frame.origin.length > 0 &&
        frame.origin !== "null" &&
        parent !== null &&
        !parent.isDestroyed() &&
        frame.origin === parent.origin &&
        verifiedOrCovered.has(frameKey(parent));
      if (sameOriginCovered) {
        verifiedOrCovered.add(frameId);
        continue;
      }
      // A new cross-origin frame appeared mid-capture.
      return null;
    }
    const entries = [...expected.entries()];
    const allClean = await runBounded(entries, previewFrameConcurrency, async ([frameId, info]) => {
      const tracked = slot.frames.get(frameId);
      if (
        !tracked ||
        tracked.contextId !== info.contextId ||
        tracked.frame.isDestroyed() ||
        currentUrls.get(frameId) !== info.url
      )
        return false;
      const verdict = await evalOne(tracked.frame, frameId, info.contextId);
      return verdict !== false;
    });
    if (!allClean) return null;
    return { mainContextId: mainTracked.contextId, frames: new Map(expected) };
  }

  /** Waits for two painted compositor frames inside the guarded main frame so capturePage cannot read stale pixels. */
  async waitPreviewPaint(
    webContents: WebContents,
    state: PreviewFrameCheckState,
    options?: {
      readonly signal?: AbortSignal;
      readonly deadlineMs?: number;
    },
  ): Promise<boolean> {
    const slot = this.#slots.get(webContents.id);
    if (!slot || webContents.isDestroyed()) return false;
    const signal = options?.signal;
    const budget = options?.deadlineMs === undefined ? 500 : options.deadlineMs - Date.now();
    if (signal?.aborted || budget <= 0) return false;
    const main = webContents.mainFrame;
    if (!main || main.isDestroyed()) return false;
    const mainId = frameKey(main);
    const tracked = slot.frames.get(mainId);
    if (!tracked || tracked.frame.isDestroyed() || tracked.contextId !== state.mainContextId)
      return false;
    const timeoutMs = Math.min(budget, 1_000);
    try {
      const result = await this.#frameRpc(
        slot,
        tracked.frame,
        mainId,
        "opensteer:editing-rpc",
        "previewPaint",
        [timeoutMs],
        state.mainContextId,
        timeoutMs + 100,
        signal,
      );
      return result === true;
    } catch {
      return false;
    }
  }

  /** Releases renderer-side preview mutation observers if capture aborts before the post-check. */
  releasePreviewGuard(
    webContents: WebContents,
    token: string,
    state: PreviewFrameCheckState,
  ): void {
    const slot = this.#slots.get(webContents.id);
    if (!slot || webContents.isDestroyed()) return;
    const sendCleanup = (frame: WebFrameMain, contextId: number) => {
      if (frame.isDestroyed() || typeof frame.send !== "function") return;
      this.#safeSend(frame, "opensteer:editing-rpc", {
        requestId: 0,
        contextId,
        method: "previewAllowed",
        args: [token, "cleanup", 0],
      });
    };
    const main = webContents.mainFrame;
    if (main && !main.isDestroyed()) sendCleanup(main, state.mainContextId);
    for (const [frameId, info] of state.frames) {
      const tracked = slot.frames.get(frameId);
      if (tracked && tracked.contextId === info.contextId) {
        sendCleanup(tracked.frame, info.contextId);
      }
    }
  }

  #findFrame(slot: PageBridgeSlot, frameId: string): WebFrameMain | null {
    const tracked = slot.frames.get(frameId);
    if (tracked && !tracked.frame.isDestroyed()) return tracked.frame;
    const main = slot.webContents.mainFrame;
    if (!main || main.isDestroyed() || !Array.isArray(main.framesInSubtree)) return null;
    for (const frame of main.framesInSubtree) {
      if (!frame.isDestroyed() && frameKey(frame) === frameId) return frame;
    }
    return null;
  }

  #pruneDestroyedFrames(slot: PageBridgeSlot): void {
    for (const [frameId, tracked] of slot.frames) {
      if (!tracked.frame.isDestroyed()) continue;
      slot.frames.delete(frameId);
      if (slot.mainFrameId === frameId) slot.mainFrameId = null;
      this.#rejectPendingForFrame(slot, frameId, "Frame destroyed.");
      slot.editing?.onFrameDestroyed(frameId, tracked.contextId);
    }
  }

  #mainRpc(
    webContents: WebContents,
    method: string,
    args: readonly unknown[],
    timeoutMs: number,
  ): Promise<unknown> {
    const slot = this.#slots.get(webContents.id);
    if (!slot || webContents.isDestroyed())
      return Promise.reject(new Error("Electron browser page is closed."));
    const main = webContents.mainFrame;
    if (!main || main.isDestroyed() || !this.hasMainFrame(webContents))
      return Promise.reject(new Error("Electron page preload is not active."));
    return this.#frameRpc(
      slot,
      main,
      frameKey(main),
      "opensteer:page-rpc",
      method,
      args,
      undefined,
      timeoutMs,
    );
  }

  #frameRpc(
    slot: PageBridgeSlot,
    frame: WebFrameMain,
    frameId: string,
    channel: "opensteer:page-rpc" | "opensteer:editing-rpc",
    method: string,
    args: readonly unknown[],
    contextId: number | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new Error(`Preload RPC ${method} aborted.`));
    if (this.#closed || slot.webContents.isDestroyed() || frame.isDestroyed())
      return Promise.reject(new Error("Target frame is unavailable."));
    if (typeof frame.send !== "function")
      return Promise.reject(new Error("Target frame does not support IPC."));
    const requestId = this.#nextRpcId++;
    return new Promise((resolve, reject) => {
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => {
        if (!slot.pendingRpcs.delete(requestId)) return;
        finish(() => reject(new Error(`Preload RPC ${method} aborted.`)));
      };
      const timer = setTimeout(() => {
        if (!slot.pendingRpcs.delete(requestId)) return;
        finish(() => reject(new Error(`Preload RPC ${method} timed out.`)));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      slot.pendingRpcs.set(requestId, {
        frameId,
        resolve: (value) => finish(() => resolve(value)),
        reject: (error) => finish(() => reject(error)),
        timer,
      });
      try {
        frame.send(channel, {
          requestId,
          ...(contextId === undefined ? {} : { contextId }),
          method,
          args,
        });
      } catch (error) {
        slot.pendingRpcs.delete(requestId);
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      }
    });
  }

  #sendToMainFrame(slot: PageBridgeSlot, channel: string, payload: unknown): void {
    const main = slot.webContents.mainFrame;
    if (main && !main.isDestroyed()) this.#safeSend(main, channel, payload);
  }

  #safeSend(frame: WebFrameMain, channel: string, payload: unknown): void {
    if (frame.isDestroyed() || typeof frame.send !== "function") return;
    try {
      frame.send(channel, payload);
    } catch {
      /* Frame detached concurrently. */
    }
  }

  #rejectPendingForFrame(slot: PageBridgeSlot, frameId: string, message: string): void {
    for (const [id, pending] of slot.pendingRpcs) {
      if (pending.frameId !== frameId) continue;
      slot.pendingRpcs.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
  }

  #rejectAllPending(slot: PageBridgeSlot, message: string): void {
    for (const [id, pending] of slot.pendingRpcs) {
      slot.pendingRpcs.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
  }

  #disposeSlot(slot: PageBridgeSlot): void {
    slot.disposeListeners();
    for (const fn of slot.onDestroy) fn();
    slot.onDestroy.clear();
    for (const resolve of slot.mainFrameWaiters) resolve(false);
    slot.mainFrameWaiters.clear();
    this.#rejectAllPending(slot, "Electron browser page is closed.");
    slot.frames.clear();
    slot.titleListeners.clear();
    slot.faviconListeners.clear();
    slot.scriptTargetWatchers.clear();
    slot.editing = null;
  }
}

function frameKey(frame: WebFrameMain): string {
  return String(frame.frameTreeNodeId);
}

function isWebDocumentUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function isFragmentOnlyChange(previous: string, next: string): boolean {
  if (previous === next) return false;
  const prevBase = previous.split("#", 1)[0];
  const nextBase = next.split("#", 1)[0];
  return prevBase === nextBase && next.includes("#");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function displayUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      url.username = "";
      url.password = "";
      value = url.href;
    }
    return value.length > 16_384 ? "opensteer:unavailable-url" : value;
  } catch {
    return "opensteer:unavailable-url";
  }
}

function sameAddress(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}
