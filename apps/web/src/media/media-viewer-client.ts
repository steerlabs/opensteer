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
  MediaPaintedStageBox,
  MediaSurfacePresentation,
  ViewerSurfaceSnapshot,
  ViewerWorkerCommand,
  ViewerWorkerEvent,
} from "./media-viewer.worker.js";

export type { MediaPaintedStageBox, MediaSurfacePresentation, ViewerSurfaceSnapshot };

export interface MediaSurfaceAttachment {
  resize(viewLongSide: number): void;
  setSurface?(surface: MediaSurfacePresentation | null): void;
  /** A hidden surface unsubscribes; shown again, it subscribes and gets a keyframe. */
  setVisible(visible: boolean): void;
  detach(): void;
}

export type DesktopMediaPortOpener = () => Promise<MessagePort>;

export class WebMediaViewerClient {
  readonly #worker: Worker;
  readonly #listeners = new Map<
    string,
    {
      canvas: HTMLCanvasElement;
      onState: (snapshot: ViewerSurfaceSnapshot) => void;
    }
  >();
  readonly #openDesktopPort: DesktopMediaPortOpener | undefined;
  #nextKey = 1;
  #disposed = false;
  #workerFailed = false;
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
      this.#worker.terminate();
      for (const [key, { canvas, onState }] of this.#listeners) {
        canvas.remove();
        onState(unavailableWorkerSnapshot(key));
      }
      this.#listeners.clear();
    };

    this.#worker.onmessage = (event: MessageEvent<ViewerWorkerEvent>) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "state") {
        this.#listeners.get(msg.snapshot.key)?.onState(msg.snapshot);
      } else if (msg.type === "port-needed" && this.#openDesktopPort && !this.#disposed) {
        void this.#connectDesktopPort(msg.request);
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
      (typeof VideoDecoder !== "undefined" || typeof createImageBitmap === "function")
    );
  }

  preconnect(): () => void {
    if (this.#disposed || this.#workerFailed) return () => {};
    const key = `warm_${this.#nextKey++}`;
    this.#post({ type: "preconnect", key });
    return () => {
      if (!this.#disposed) this.#post({ type: "release-preconnect", key });
    };
  }

  attachCanvas(
    canvas: HTMLCanvasElement,
    options: {
      /** A browser tab, or a Mac window or phone screen by its display source. */
      readonly target: MediaSubscribeTarget;
      readonly mode: "control" | "watch";
      readonly viewLongSide: number;
      readonly visible: boolean;
      readonly surface?: MediaSurfacePresentation | null;
      readonly onState: (snapshot: ViewerSurfaceSnapshot) => void;
    },
  ): MediaSurfaceAttachment {
    if (this.#disposed) throw new Error("WebMediaViewerClient is disposed.");
    const key = `surface_${this.#nextKey++}`;
    if (this.#workerFailed) {
      queueMicrotask(() => options.onState(unavailableWorkerSnapshot(key)));
      return {
        resize: () => undefined,
        setSurface: () => undefined,
        setVisible: () => undefined,
        detach: () => undefined,
      };
    }
    const offscreen = canvas.transferControlToOffscreen();
    this.#listeners.set(key, { canvas, onState: options.onState });
    this.#worker.postMessage(
      {
        type: "attach",
        key,
        target: options.target,
        mode: options.mode,
        canvas: offscreen,
        viewLongSide: Math.max(64, Math.round(options.viewLongSide)),
        visible: options.visible,
        ...(options.surface !== undefined ? { surface: options.surface } : {}),
      } satisfies ViewerWorkerCommand,
      [offscreen],
    );
    let detached = false;
    return {
      resize: (viewLongSide) => {
        if (detached || this.#disposed) return;
        this.#post({ type: "resize", key, viewLongSide: Math.max(64, Math.round(viewLongSide)) });
      },
      setSurface: (surface) => {
        if (detached || this.#disposed) return;
        this.#post({ type: "surface", key, surface });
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
    if (!this.#disposed) this.#post({ type: "pause" });
  }

  resume(): void {
    if (!this.#disposed) this.#post({ type: "resume" });
  }

  reconnect(): void {
    if (!this.#disposed) this.#post({ type: "reconnect" });
  }

  nudgeReconnect(): void {
    if (!this.#disposed) this.#post({ type: "nudge-reconnect" });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    // A terminated worker leaves the last transferred bitmap on its DOM canvas.
    for (const { canvas } of this.#listeners.values()) canvas.remove();
    this.#listeners.clear();
    this.#post({ type: "dispose" });
    this.#worker.terminate();
  }

  // The worker owns reconnect policy for both transports. A late port can only bind
  // to its original request, never to a subsequent login or subscription.
  async #connectDesktopPort(request: number): Promise<void> {
    if (!this.#openDesktopPort) return;
    let port: MessagePort | null;
    try {
      port = await this.#openDesktopPort();
    } catch {
      port = null;
    }
    if (this.#disposed || this.#workerFailed) {
      try {
        port?.postMessage({ type: "close", code: 1000, reason: "stale-port" });
      } catch {
        // The port may already be disconnected.
      }
      port?.close();
      return;
    }
    this.#worker.postMessage(
      { type: "connect-port", request, port } satisfies ViewerWorkerCommand,
      port ? [port] : [],
    );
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
