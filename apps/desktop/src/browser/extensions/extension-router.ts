import {
  ipcMain,
  type Extension,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type ServiceWorkerMain,
  type Session,
  type WebContents,
  type WebFrameMain,
} from "electron";
import { extensionIdFromOrigin, isRecord } from "./permissions.js";

export const EXTENSION_CALL_CHANNEL = "opensteer-crx:call";
export const EXTENSION_LISTEN_CHANNEL = "opensteer-crx:listen";
export const EXTENSION_UNLISTEN_CHANNEL = "opensteer-crx:unlisten";
export const EXTENSION_EVENT_PREFIX = "opensteer-crx:event:";
const ON_INSTALLED = "runtime.onInstalled";
const WORKER_READY_TIMEOUT_MS = 10_000;

export interface ExtensionCallContext {
  readonly type: "frame" | "service-worker";
  readonly extension: Extension;
  readonly sender: WebContents | ServiceWorkerMain;
  readonly frame?: WebFrameMain;
}

export type ExtensionCallHandler = (
  context: ExtensionCallContext,
  ...args: unknown[]
) => unknown | Promise<unknown>;

type FrameListener = {
  readonly type: "frame";
  readonly extensionId: string;
  readonly host: WebContents;
  readonly frame: WebFrameMain;
};

type WorkerListener = {
  readonly type: "service-worker";
  readonly extensionId: string;
  versionId: number;
};

type EventListenerEntry = FrameListener | WorkerListener;

type WorkerRecord = {
  readonly extensionId: string;
  readonly generation: number;
  readonly worker: ServiceWorkerMain;
  state: "starting" | "running" | "stalled";
  ready: PromiseWithResolvers<boolean>;
  startupTimer: NodeJS.Timeout | undefined;
  readonly detach: () => void;
};

type WorkerIpcEvent = {
  readonly type: "service-worker";
  readonly session: Session;
  readonly serviceWorker: ServiceWorkerMain;
};

function isWorkerEvent(
  event: IpcMainInvokeEvent | IpcMainEvent | WorkerIpcEvent,
): event is WorkerIpcEvent {
  return (event as { readonly type?: unknown }).type === "service-worker";
}

/**
 * Derives the calling extension's ID strictly from Electron's trusted `senderFrame.origin`
 * or `serviceWorker.scope` — never from any renderer-supplied argument or enclosing tab URL.
 */
export function resolveCallerExtension(
  session: Session,
  event: IpcMainInvokeEvent | IpcMainEvent | WorkerIpcEvent,
): ExtensionCallContext | null {
  if (isWorkerEvent(event)) {
    if (event.session !== session) return null;
    const extensionId = extensionIdFromOrigin(event.serviceWorker?.scope);
    if (!extensionId) return null;
    const extension = session.extensions.getExtension(extensionId);
    if (!extension) return null;
    return { type: "service-worker", extension, sender: event.serviceWorker };
  }
  if (event.sender.session !== session) return null;
  const frame = event.senderFrame;
  if (!frame || frame.isDestroyed()) return null;
  const extensionId = extensionIdFromOrigin(frame.origin);
  if (!extensionId) return null;
  const extension = session.extensions.getExtension(extensionId);
  if (!extension) return null;
  return { type: "frame", extension, sender: event.sender, frame };
}

class RoutingDelegate {
  static #instance: RoutingDelegate | null = null;
  readonly #routers = new Map<Session, ExtensionRouter>();

  static get(): RoutingDelegate {
    return (RoutingDelegate.#instance ??= new RoutingDelegate());
  }

  private constructor() {
    ipcMain.handle(EXTENSION_CALL_CHANNEL, (event, method: unknown, ...args: unknown[]) => {
      const session = event.sender.session;
      const router = this.#routers.get(session);
      if (!router) throw new Error("Extensions are not active in this session.");
      return router.dispatchCall(event, method, args);
    });
    ipcMain.on(EXTENSION_LISTEN_CHANNEL, (event, eventName: unknown) => {
      const router = this.#routers.get(event.sender.session);
      router?.registerListener(event, eventName);
    });
    ipcMain.on(EXTENSION_UNLISTEN_CHANNEL, (event, eventName: unknown) => {
      const router = this.#routers.get(event.sender.session);
      router?.unregisterListener(event, eventName);
    });
  }

  attach(router: ExtensionRouter): () => void {
    const { session } = router;
    this.#routers.set(session, router);
    return () => {
      if (this.#routers.get(session) === router) this.#routers.delete(session);
    };
  }
}

/**
 * Per-Session extension IPC router. Every API call and event subscription is bound to
 * the caller's exact live `WebFrameMain` or `ServiceWorkerMain` origin in main, and
 * re-verified before every event delivery.
 */
export class ExtensionRouter {
  readonly session: Session;
  readonly #handlers = new Map<string, ExtensionCallHandler>();
  readonly #listeners = new Map<string, EventListenerEntry[]>();
  readonly #observedHosts = new Map<WebContents, () => void>();
  readonly #detachDelegate: () => void;
  readonly #generations = new Map<string, number>();
  readonly #workers = new Map<number, WorkerRecord>();
  readonly #pendingInstall = new Map<string, readonly unknown[]>();
  readonly #isFrameAllowed: (contents: WebContents, name: string) => boolean;
  #disposed = false;

  constructor(
    session: Session,
    isFrameAllowed: (contents: WebContents, name: string) => boolean = () => true,
  ) {
    this.session = session;
    this.#isFrameAllowed = isFrameAllowed;
    this.#detachDelegate = RoutingDelegate.get().attach(this);
    session.extensions.on("extension-loaded", this.#changeGeneration);
    session.extensions.on("extension-unloaded", this.#changeGeneration);
    session.serviceWorkers.on("running-status-changed", this.#onWorkerStatus);
  }

  readonly #changeGeneration = (_event: Electron.Event, extension: Extension) => {
    const { id } = extension;
    this.#generations.set(id, this.#generation(id) + 1);
    this.#pendingInstall.delete(id);
    this.#pruneListeners((entry) => entry.extensionId !== id);
    for (const [versionId, worker] of this.#workers) {
      if (worker.extensionId === id) this.#detachWorker(versionId);
    }
  };

  readonly #onWorkerStatus = ({
    runningStatus,
    versionId,
  }: Electron.ServiceWorkersRunningStatusChangedEventParams) => {
    if (runningStatus === "running") {
      const record = this.#workers.get(versionId) ?? this.#attachWorker(versionId, true);
      if (!record) return;
      clearTimeout(record.startupTimer);
      record.startupTimer = undefined;
      if (record.state === "stalled") {
        record.ready = Promise.withResolvers<boolean>();
      }
      record.state = "running";
      record.ready.resolve(true);
      const listener = this.#listeners
        .get(ON_INSTALLED)
        ?.find(
          (entry): entry is WorkerListener =>
            entry.type === "service-worker" &&
            entry.extensionId === record.extensionId &&
            entry.versionId === versionId,
        );
      if (listener) this.#deliverPendingInstall(listener);
      return;
    }
    if (runningStatus === "stopping" || runningStatus === "stopped") {
      this.#detachWorker(versionId);
      return;
    }
    if (runningStatus !== "starting") return;
    this.#attachWorker(versionId, false);
  };

  #attachWorker(versionId: number, running: boolean): WorkerRecord | undefined {
    const worker = this.session.serviceWorkers.getWorkerFromVersionID(versionId);
    const extensionId = extensionIdFromOrigin(worker?.scope);
    if (!worker || !extensionId || !this.session.extensions.getExtension(extensionId)) {
      return undefined;
    }
    this.#detachWorker(versionId);
    const event: WorkerIpcEvent = {
      type: "service-worker",
      session: this.session,
      serviceWorker: worker,
    };
    const ipc = worker.ipc;
    const listen = (_event: unknown, name: unknown) => this.registerListener(event, name);
    const unlisten = (_event: unknown, name: unknown) => this.unregisterListener(event, name);
    ipc.handle(EXTENSION_CALL_CHANNEL, (_event, method: unknown, ...args: unknown[]) =>
      this.dispatchCall(event, method, args),
    );
    ipc.on(EXTENSION_LISTEN_CHANNEL, listen);
    ipc.on(EXTENSION_UNLISTEN_CHANNEL, unlisten);
    const ready = Promise.withResolvers<boolean>();
    if (running) ready.resolve(true);
    const record: WorkerRecord = {
      extensionId,
      generation: this.#generation(extensionId),
      worker,
      state: running ? "running" : "starting",
      ready,
      startupTimer: running
        ? undefined
        : setTimeout(() => this.#stallWorker(versionId), WORKER_READY_TIMEOUT_MS).unref(),
      detach: () => {
        ipc.removeHandler(EXTENSION_CALL_CHANNEL);
        ipc.removeListener(EXTENSION_LISTEN_CHANNEL, listen);
        ipc.removeListener(EXTENSION_UNLISTEN_CHANNEL, unlisten);
      },
    };
    this.#workers.set(versionId, record);
    return record;
  }

  #stallWorker(versionId: number): void {
    const record = this.#workers.get(versionId);
    if (!record || record.state !== "starting") return;
    if (record.worker.isDestroyed()) {
      this.#detachWorker(versionId);
      return;
    }
    clearTimeout(record.startupTimer);
    record.startupTimer = undefined;
    record.state = "stalled";
    record.ready.resolve(false);
  }

  #detachWorker(versionId: number): void {
    const record = this.#workers.get(versionId);
    if (!record) return;
    this.#workers.delete(versionId);
    clearTimeout(record.startupTimer);
    record.ready.resolve(false);
    record.detach();
  }

  #generation(extensionId: string): number {
    return this.#generations.get(extensionId) ?? 0;
  }

  #resolveCaller(event: IpcMainInvokeEvent | IpcMainEvent | WorkerIpcEvent, name: string) {
    if (!isWorkerEvent(event) && !this.#isFrameAllowed(event.sender, name)) return null;
    return resolveCallerExtension(this.session, event);
  }

  handle(method: string, handler: ExtensionCallHandler): void {
    this.#handlers.set(method, handler);
  }

  async dispatchCall(
    event: IpcMainInvokeEvent | WorkerIpcEvent,
    method: unknown,
    args: unknown[],
  ): Promise<unknown> {
    if (this.#disposed) throw new Error("Extension router is closed.");
    if (typeof method !== "string") throw new Error("Invalid extension API method.");
    const handler = this.#handlers.get(method);
    if (!handler) throw new Error(`Unsupported extension API: ${method}`);
    const caller = this.#resolveCaller(event, method);
    if (!caller) throw new Error(`Unauthorized extension API caller for ${method}.`);
    return await handler(caller, ...args);
  }

  registerListener(event: IpcMainEvent | WorkerIpcEvent, eventName: unknown): void {
    if (this.#disposed || typeof eventName !== "string" || !eventName) return;
    const caller = this.#resolveCaller(event, eventName);
    if (!caller) return;
    const entry: EventListenerEntry =
      caller.type === "frame" && caller.frame
        ? {
            type: "frame",
            extensionId: caller.extension.id,
            host: caller.sender as WebContents,
            frame: caller.frame,
          }
        : {
            type: "service-worker",
            extensionId: caller.extension.id,
            versionId: (caller.sender as ServiceWorkerMain).versionId,
          };
    const list = this.#listeners.get(eventName) ?? [];
    const existing = list.find((item) => sameListener(item, entry));
    if (existing) {
      if (existing.type === "service-worker" && entry.type === "service-worker") {
        existing.versionId = entry.versionId;
        if (eventName === ON_INSTALLED) this.#deliverPendingInstall(existing);
      }
      return;
    }
    list.push(entry);
    this.#listeners.set(eventName, list);
    if (entry.type === "frame" && !this.#observedHosts.has(entry.host)) {
      this.#observeHost(entry.host);
    }
    if (entry.type === "service-worker" && eventName === ON_INSTALLED) {
      this.#deliverPendingInstall(entry);
    }
  }

  unregisterListener(event: IpcMainEvent | WorkerIpcEvent, eventName: unknown): void {
    if (typeof eventName !== "string" || !eventName) return;
    const caller = this.#resolveCaller(event, eventName);
    if (!caller) return;
    const target: EventListenerEntry =
      caller.type === "frame" && caller.frame
        ? {
            type: "frame",
            extensionId: caller.extension.id,
            host: caller.sender as WebContents,
            frame: caller.frame,
          }
        : {
            type: "service-worker",
            extensionId: caller.extension.id,
            versionId: (caller.sender as ServiceWorkerMain).versionId,
          };
    this.#pruneListeners((item) => !sameListener(item, target), eventName);
  }

  /** Sends an event to a single extension's registered listeners. */
  sendToExtension(extensionId: string, eventName: string, ...args: unknown[]): void {
    if (this.#disposed) return;
    const entries =
      this.#listeners.get(eventName)?.filter((entry) => entry.extensionId === extensionId) ?? [];
    const channel = `${EXTENSION_EVENT_PREFIX}${eventName}`;
    if (eventName === ON_INSTALLED) {
      const manifest: unknown = this.session.extensions.getExtension(extensionId)?.manifest;
      if (
        entries.some((entry) => entry.type === "service-worker") ||
        (isRecord(manifest) &&
          isRecord(manifest.background) &&
          typeof manifest.background.service_worker === "string")
      ) {
        // Keep the event for this load until the worker accepts delivery.
        this.#pendingInstall.set(extensionId, args);
      }
    }
    for (const entry of entries) this.#deliver(entry, eventName, channel, args);
  }

  /**
   * Broadcasts an event with per-extension authorization and payload sanitization.
   * Return `null` from `authorize` to skip an extension; return an args array to deliver.
   * Optional `canDeliver` is re-checked asynchronously right before delivering to a woken worker.
   */
  broadcastAuthorized(
    eventName: string,
    authorize: (extension: Extension) => readonly unknown[] | null,
    canDeliver?: () => boolean,
  ): void {
    if (this.#disposed) return;
    if (canDeliver && !canDeliver()) return;
    const list = this.#listeners.get(eventName);
    if (!list?.length) return;
    const channel = `${EXTENSION_EVENT_PREFIX}${eventName}`;
    const decisions = new Map<string, readonly unknown[] | null>();
    for (const entry of list.slice()) {
      let args = decisions.get(entry.extensionId);
      if (args === undefined) {
        const extension = this.session.extensions.getExtension(entry.extensionId);
        args = extension ? authorize(extension) : null;
        decisions.set(entry.extensionId, args);
      }
      if (args) this.#deliver(entry, eventName, channel, args, canDeliver);
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const unobserve of this.#observedHosts.values()) unobserve();
    this.#observedHosts.clear();
    this.#listeners.clear();
    this.#handlers.clear();
    this.#pendingInstall.clear();
    this.#generations.clear();
    this.session.extensions.off("extension-loaded", this.#changeGeneration);
    this.session.extensions.off("extension-unloaded", this.#changeGeneration);
    this.session.serviceWorkers.off("running-status-changed", this.#onWorkerStatus);
    for (const versionId of this.#workers.keys()) this.#detachWorker(versionId);
    this.#detachDelegate();
  }

  #observeHost(host: WebContents): void {
    const pruneNavigatedFrame = (processId: number, routingId: number) => {
      this.#pruneListeners(
        (item) =>
          item.type !== "frame" ||
          item.host !== host ||
          (!item.frame.isDestroyed() &&
            !(item.frame.processId === processId && item.frame.routingId === routingId) &&
            extensionIdFromOrigin(item.frame.origin) === item.extensionId),
      );
    };
    const onDidStartNav = (
      _event: Electron.Event,
      _url: string,
      isInPlace: boolean,
      _isMainFrame: boolean,
      frameProcessId: number,
      frameRoutingId: number,
    ) => {
      if (isInPlace) return;
      pruneNavigatedFrame(frameProcessId, frameRoutingId);
    };
    const onDidFrameNav = (
      _event: Electron.Event,
      _url: string,
      _code: number,
      _status: string,
      _isMainFrame: boolean,
      frameProcessId: number,
      frameRoutingId: number,
    ) => {
      pruneNavigatedFrame(frameProcessId, frameRoutingId);
    };
    const onDestroyed = () => {
      this.#observedHosts.delete(host);
      this.#pruneListeners((item) => item.type !== "frame" || item.host !== host);
    };
    host.on("did-start-navigation", onDidStartNav);
    host.on("did-frame-navigate", onDidFrameNav);
    host.once("destroyed", onDestroyed);
    this.#observedHosts.set(host, () => {
      if (!host.isDestroyed()) {
        host.off("did-start-navigation", onDidStartNav);
        host.off("did-frame-navigate", onDidFrameNav);
        host.off("destroyed", onDestroyed);
      }
    });
  }

  #deliver(
    entry: EventListenerEntry,
    eventName: string,
    channel: string,
    args: readonly unknown[],
    canDeliver?: () => boolean,
  ): void {
    if (entry.type === "service-worker") {
      void this.#deliverToWorker(entry, eventName, channel, args, canDeliver).catch(
        () => undefined,
      );
      return;
    }
    // Re-verify frame identity immediately before delivery so navigation to another
    // origin or extension can never receive events authorized for the previous document.
    if (
      (canDeliver && !canDeliver()) ||
      entry.host.isDestroyed() ||
      entry.frame.isDestroyed() ||
      !this.#isFrameAllowed(entry.host, eventName) ||
      extensionIdFromOrigin(entry.frame.origin) !== entry.extensionId
    ) {
      this.#pruneListeners((item) => !sameListener(item, entry), eventName);
      return;
    }
    entry.frame.send(channel, ...args);
  }

  #deliverPendingInstall(entry: WorkerListener): void {
    const pending = this.#pendingInstall.get(entry.extensionId);
    if (pending)
      this.#deliver(entry, ON_INSTALLED, `${EXTENSION_EVENT_PREFIX}${ON_INSTALLED}`, pending);
  }

  async #deliverToWorker(
    entry: WorkerListener,
    eventName: string,
    channel: string,
    args: readonly unknown[],
    canDeliver?: () => boolean,
  ): Promise<void> {
    const { extensionId } = entry;
    const generation = this.#generation(extensionId);
    const candidate = this.#workers.get(entry.versionId);
    const active =
      candidate && candidate.state !== "stalled" && !candidate.worker.isDestroyed()
        ? candidate
        : undefined;
    let worker: ServiceWorkerMain;
    try {
      // Asking Chromium to start a worker that is still registering can reject.
      worker =
        active?.worker ??
        (await this.session.serviceWorkers.startWorkerForScope(
          `chrome-extension://${extensionId}/`,
        ));
    } catch {
      for (const [versionId, record] of this.#workers) {
        if (
          record.extensionId === extensionId &&
          record.generation === generation &&
          record.state === "starting"
        ) {
          this.#stallWorker(versionId);
        }
      }
      return;
    }

    // Electron can resolve startWorkerForScope while the worker is still
    // starting. Sending IPC before it reaches running silently drops the event.
    const record = active ?? this.#workers.get(worker.versionId);
    if (record) {
      if (
        record.worker !== worker ||
        record.generation !== generation ||
        !(await record.ready.promise) ||
        this.#workers.get(worker.versionId) !== record
      )
        return;
    } else if (!Object.hasOwn(this.session.serviceWorkers.getAllRunning(), worker.versionId)) {
      return;
    }

    if (
      this.#disposed ||
      (canDeliver && !canDeliver()) ||
      !this.#listeners.get(eventName)?.includes(entry) ||
      !this.session.extensions.getExtension(extensionId) ||
      worker.isDestroyed() ||
      extensionIdFromOrigin(worker.scope) !== extensionId ||
      (eventName === ON_INSTALLED && this.#pendingInstall.get(extensionId) !== args) ||
      this.#generation(extensionId) !== generation
    )
      return;
    worker.send(channel, ...args);
    if (eventName === ON_INSTALLED && this.#pendingInstall.get(extensionId) === args) {
      this.#pendingInstall.delete(extensionId);
    }
  }

  #pruneListeners(predicate: (entry: EventListenerEntry) => boolean, onlyEvent?: string): void {
    const keys = onlyEvent ? [onlyEvent] : [...this.#listeners.keys()];
    for (const key of keys) {
      const list = this.#listeners.get(key);
      if (!list) continue;
      const next = list.filter(predicate);
      if (next.length) this.#listeners.set(key, next);
      else this.#listeners.delete(key);
    }
    const retained = new Set<WebContents>();
    for (const list of this.#listeners.values()) {
      for (const entry of list) {
        if (entry.type === "frame") retained.add(entry.host);
      }
    }
    for (const [host, unobserve] of this.#observedHosts) {
      if (retained.has(host)) continue;
      unobserve();
      this.#observedHosts.delete(host);
    }
  }
}

function sameListener(left: EventListenerEntry, right: EventListenerEntry): boolean {
  if (left.type !== right.type || left.extensionId !== right.extensionId) return false;
  if (left.type === "frame" && right.type === "frame") {
    return left.host === right.host && left.frame === right.frame;
  }
  return true;
}
