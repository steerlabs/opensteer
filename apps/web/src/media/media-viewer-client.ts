/**
 * Main-thread controller for the dedicated off-main-thread `media-viewer.worker.ts`.
 *
 * Transfers `<canvas>` control via `transferControlToOffscreen()` once on mount
 * and receives ONLY lightweight state/config snapshots back — zero per-frame
 * work ever executes on React's main thread.
 *
 * Supports both:
 * - Web browsers: Worker opens `wss://<host>/v1/media` directly.
 * - Electron Desktop: Main opens `/v1/media` (preserving `connect-src 'self'`)
 *   and transfers a zero-copy `MessagePort` straight into the Worker; on drop,
 *   automatically requests a fresh port with bounded backoff.
 */

import type { MediaSubscribeTarget } from "@opensteer/media";
import type {
  ViewerSurfaceSnapshot,
  ViewerWorkerCommand,
  ViewerWorkerEvent,
} from "./media-viewer.worker.js";

export type { ViewerSurfaceSnapshot };

export interface MediaSurfaceAttachment {
  resize(viewLongSide: number): void;
  /** A hidden surface unsubscribes; shown again, it subscribes and gets a keyframe. */
  setVisible(visible: boolean): void;
  detach(): void;
}

export type DesktopMediaPortOpener = () => Promise<MessagePort>;

export class WebMediaViewerClient {
  readonly #worker: Worker;
  readonly #listeners = new Map<string, (snapshot: ViewerSurfaceSnapshot) => void>();
  readonly #openDesktopPort: DesktopMediaPortOpener | undefined;
  #nextKey = 1;
  #disposed = false;
  #workerFailed = false;
  #reconnectAttempts = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #openingPort = false;

  constructor(
    init: { readonly wsUrl: string } | { readonly openDesktopPort: DesktopMediaPortOpener },
  ) {
    this.#worker = new Worker(new URL("./media-viewer.worker.ts", import.meta.url), {
      type: "module",
    });
    this.#openDesktopPort = "openDesktopPort" in init ? init.openDesktopPort : undefined;

    this.#worker.onerror = () => {
      if (this.#disposed || this.#workerFailed) return;
      this.#workerFailed = true;
      if (this.#reconnectTimer !== null) {
        clearTimeout(this.#reconnectTimer);
        this.#reconnectTimer = null;
      }
      for (const [key, listener] of Array.from(this.#listeners.entries())) {
        listener(unavailableWorkerSnapshot(key));
      }
      this.#listeners.clear();
    };

    this.#worker.onmessage = (event: MessageEvent<ViewerWorkerEvent>) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "state") {
        this.#listeners.get(msg.snapshot.key)?.(msg.snapshot);
      } else if (msg.type === "port-needed" && this.#openDesktopPort && !this.#disposed) {
        void this.#connectDesktopPort();
      } else if (msg.type === "port-closed" && this.#openDesktopPort && !this.#disposed) {
        if (msg.code === 4010) return; // update-required: do not reconnect
        this.#scheduleDesktopPortReconnect();
      }
    };

    if ("wsUrl" in init) {
      this.#post({ type: "connect-ws", url: init.wsUrl });
    } else {
      this.#post({ type: "init-port-mode" });
    }
  }

  get workerFailed(): boolean {
    return this.#workerFailed;
  }

  static isSupported(): boolean {
    return (
      typeof Worker !== "undefined" &&
      typeof HTMLCanvasElement !== "undefined" &&
      typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function" &&
      typeof VideoDecoder !== "undefined"
    );
  }

  attachCanvas(
    canvas: HTMLCanvasElement,
    options: {
      /** A browser tab, or a Mac window or phone screen by its display source. */
      readonly target: MediaSubscribeTarget;
      readonly mode: "control" | "watch";
      readonly viewLongSide: number;
      readonly visible: boolean;
      readonly onState: (snapshot: ViewerSurfaceSnapshot) => void;
    },
  ): MediaSurfaceAttachment {
    if (this.#disposed) throw new Error("WebMediaViewerClient is disposed.");
    const key = `surface_${this.#nextKey++}`;
    if (this.#workerFailed) {
      queueMicrotask(() => options.onState(unavailableWorkerSnapshot(key)));
      return {
        resize: () => undefined,
        setVisible: () => undefined,
        detach: () => undefined,
      };
    }
    this.#listeners.set(key, options.onState);
    const offscreen = canvas.transferControlToOffscreen();
    this.#worker.postMessage(
      {
        type: "attach",
        key,
        target: options.target,
        mode: options.mode,
        canvas: offscreen,
        viewLongSide: Math.max(64, Math.round(options.viewLongSide)),
        visible: options.visible,
      } satisfies ViewerWorkerCommand,
      [offscreen],
    );
    let detached = false;
    return {
      resize: (viewLongSide) => {
        if (detached || this.#disposed) return;
        this.#post({ type: "resize", key, viewLongSide: Math.max(64, Math.round(viewLongSide)) });
      },
      setVisible: (visible) => {
        if (!detached && !this.#disposed) this.#post({ type: "visible", key, visible });
      },
      detach: () => {
        if (detached) return;
        detached = true;
        this.#listeners.delete(key);
        if (!this.#disposed) this.#post({ type: "detach", key });
      },
    };
  }

  pause(): void {
    if (this.#disposed) return;
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#post({ type: "pause" });
  }

  resume(): void {
    if (this.#disposed) return;
    this.#post({ type: "resume" });
  }

  reconnect(): void {
    if (this.#disposed) return;
    if (this.#openDesktopPort) {
      if (this.#reconnectTimer !== null) {
        clearTimeout(this.#reconnectTimer);
        this.#reconnectTimer = null;
      }
      this.#reconnectAttempts = 0;
      void this.#connectDesktopPort();
    } else {
      this.#post({ type: "reconnect" });
    }
  }

  nudgeReconnect(): void {
    if (this.#disposed) return;
    if (this.#openDesktopPort) {
      if (this.#reconnectTimer !== null) {
        clearTimeout(this.#reconnectTimer);
        this.#reconnectTimer = null;
        this.#reconnectAttempts = 0;
        void this.#connectDesktopPort();
      } else {
        this.#post({ type: "nudge-reconnect" });
      }
    } else {
      this.#post({ type: "nudge-reconnect" });
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#listeners.clear();
    this.#post({ type: "dispose" });
    this.#worker.terminate();
  }

  async #connectDesktopPort(): Promise<void> {
    if (this.#disposed || !this.#openDesktopPort || this.#openingPort) return;
    this.#openingPort = true;
    try {
      const port = await this.#openDesktopPort();
      if (this.#disposed) {
        port.close();
        return;
      }
      this.#reconnectAttempts = 0;
      this.#worker.postMessage({ type: "connect-port", port } satisfies ViewerWorkerCommand, [
        port,
      ]);
    } catch {
      if (!this.#disposed) this.#scheduleDesktopPortReconnect();
    } finally {
      this.#openingPort = false;
    }
  }

  #scheduleDesktopPortReconnect(): void {
    if (this.#disposed || this.#reconnectTimer !== null || !this.#openDesktopPort) return;
    const delay = Math.min(4_000, 250 * 2 ** Math.min(this.#reconnectAttempts, 4));
    this.#reconnectAttempts += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#connectDesktopPort();
    }, delay);
  }

  #post(cmd: ViewerWorkerCommand): void {
    if (this.#workerFailed) return;
    this.#worker.postMessage(cmd);
  }
}

function unavailableWorkerSnapshot(key: string): ViewerSurfaceSnapshot {
  return {
    key,
    phase: "failed",
    reason: "media-plane-unsupported",
    stale: true,
    picture: "none",
    config: null,
    displayedEpoch: null,
    displayedGeometryRevision: null,
  };
}

/**
 * Renderer-side helper to obtain a transferred Electron `MessagePort` from
 * `window.opensteerDesktop.openHostMediaPort` across `contextIsolation`.
 */
export function openDesktopHostMediaPort(
  bridge: {
    openHostMediaPort(input?: {
      readonly requestId?: string;
      readonly expectedDeploymentId?: string;
    }): Promise<{ readonly requestId: string }>;
  },
  expectedDeploymentId?: string,
): Promise<MessagePort> {
  return new Promise<MessagePort>((resolve, reject) => {
    const requestId = crypto.randomUUID();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onMessage);
      reject(new Error("Timed out waiting for Desktop host media port."));
    }, 10_000);

    const onMessage = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data as { type?: unknown; requestId?: unknown } | null;
      if (
        !data ||
        data.type !== "opensteer.desktop.host.media.port" ||
        data.requestId !== requestId
      ) {
        return;
      }
      const port = event.ports[0];
      if (!port) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(port);
    };

    window.addEventListener("message", onMessage);
    void bridge
      .openHostMediaPort({
        requestId,
        ...(expectedDeploymentId !== undefined ? { expectedDeploymentId } : {}),
      })
      .catch((error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        reject(error);
      });
  });
}
