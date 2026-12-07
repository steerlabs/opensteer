import { BoundedInboxOverflowError } from "@opensteer/shared/boundedAsyncInbox";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import WebSocket, { type RawData } from "ws";

export const defaultMaxQueuedFrames = 64;
export const defaultMaxQueuedBytes = 1 * 1024 * 1024;

export interface QueuedSocketFrame {
  readonly data: Buffer;
  readonly isBinary: boolean;
}

export interface SocketFrameQueueOptions {
  readonly closeMessage?: string;
  readonly maxBytes?: number;
  readonly maxItems?: number;
  readonly overflowCloseReason?: string;
}

/**
 * Owns a WebSocket's `"message"` listener from the moment the socket is created
 * so frames sent immediately after a handshake reply (in the same TCP read or
 * while an async attach callback runs) are buffered rather than dropped before
 * steady-state dispatch begins.
 */
export class SocketFrameQueue {
  readonly #socket: WebSocket;
  readonly #closeMessage: string;
  readonly #overflowCloseReason: string;
  readonly #maxBytes: number;
  readonly #maxItems: number;
  readonly #queue: QueuedSocketFrame[] = [];
  #queuedBytes = 0;
  #waiter: {
    readonly resolve: (frame: QueuedSocketFrame) => void;
    readonly reject: (error: Error) => void;
    readonly cleanup: () => void;
  } | null = null;
  #sink: ((frame: QueuedSocketFrame) => void) | null = null;
  #draining = false;
  #disposed = false;
  #ended: Error | null = null;

  readonly #onMessage = (raw: RawData, isBinary: boolean): void => {
    if (this.#disposed || this.#ended) return;
    const data = rawDataBuffer(raw);
    const frame: QueuedSocketFrame = { data, isBinary };
    if (this.#sink && !this.#draining) {
      if (this.#socket.readyState === WebSocket.OPEN) {
        this.#sink(frame);
      }
      return;
    }
    if (this.#waiter) {
      if (data.byteLength > this.#maxBytes) {
        this.#overflow();
        return;
      }
      const waiter = this.#waiter;
      this.#waiter = null;
      waiter.cleanup();
      waiter.resolve(frame);
      return;
    }
    if (
      this.#queue.length >= this.#maxItems ||
      this.#queuedBytes + data.byteLength > this.#maxBytes
    ) {
      this.#overflow();
      return;
    }
    this.#queue.push(frame);
    this.#queuedBytes += data.byteLength;
  };

  readonly #onClose = (): void => {
    this.#end(new Error(this.#closeMessage));
  };

  readonly #onError = (error: unknown): void => {
    this.#end(error instanceof Error ? error : new Error("The socket failed"));
  };

  constructor(socket: WebSocket, options: SocketFrameQueueOptions = {}) {
    this.#socket = socket;
    this.#closeMessage = options.closeMessage ?? "The socket closed during the handshake";
    this.#overflowCloseReason = options.overflowCloseReason ?? "Runner input queue exceeded";
    this.#maxBytes = options.maxBytes ?? defaultMaxQueuedBytes;
    this.#maxItems = options.maxItems ?? defaultMaxQueuedFrames;
    socket.on("message", this.#onMessage);
    socket.once("close", this.#onClose);
    socket.once("error", this.#onError);
  }

  get ended(): Error | null {
    return this.#ended;
  }

  next(
    signal: AbortSignal,
    timeoutMs: number,
    timeoutMessage: string,
    abortMessage = "The connection was aborted",
  ): Promise<QueuedSocketFrame> {
    if (this.#disposed) {
      return Promise.reject(this.#ended ?? new Error("Socket frame queue disposed"));
    }
    if (this.#sink) {
      return Promise.reject(new Error("Socket frame queue already switched to live dispatch"));
    }
    if (this.#waiter) {
      return Promise.reject(new Error("Socket frame queue already has a pending reader"));
    }
    if (signal.aborted) {
      return Promise.reject(new Error(abortMessage));
    }
    const buffered = this.#queue.shift();
    if (buffered) {
      this.#queuedBytes -= buffered.data.byteLength;
      return Promise.resolve(buffered);
    }
    if (this.#ended) return Promise.reject(this.#ended);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#waiter?.resolve === resolve) {
          this.#waiter = null;
          cleanup();
          reject(new Error(timeoutMessage));
        }
      }, timeoutMs);
      timer.unref();
      const onAbort = () => {
        if (this.#waiter?.resolve === resolve) {
          this.#waiter = null;
          cleanup();
          reject(new Error(abortMessage));
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#waiter = { resolve, reject, cleanup };
    });
  }

  /**
   * Transitions from handshake reads to live dispatch, delivering every frame
   * that arrived after the handshake in arrival order.
   */
  drainTo(sink: (frame: QueuedSocketFrame) => void): void {
    if (this.#disposed || this.#ended) {
      throw this.#ended ?? new Error("Socket frame queue disposed");
    }
    if (this.#socket.readyState !== WebSocket.OPEN) {
      const error = new Error(this.#closeMessage);
      this.#end(error);
      throw error;
    }
    if (this.#sink || this.#draining) {
      throw new Error("Socket frame queue already switched to live dispatch");
    }
    if (this.#waiter) {
      throw new Error("Socket frame queue already has a pending reader");
    }
    this.#sink = sink;
    this.#draining = true;
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    try {
      while (
        this.#queue.length > 0 &&
        this.#sink === sink &&
        !this.#disposed &&
        !this.#ended &&
        this.#socket.readyState === WebSocket.OPEN
      ) {
        const frame = this.#queue.shift()!;
        this.#queuedBytes -= frame.data.byteLength;
        sink(frame);
      }
    } finally {
      this.#draining = false;
    }
  }

  dispose(reason?: Error): void {
    this.#disposed = true;
    this.#ended ??= reason ?? new Error("Socket frame queue disposed");
    this.#sink = null;
    this.#queue.length = 0;
    this.#queuedBytes = 0;
    this.#socket.off("message", this.#onMessage);
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    if (this.#waiter) {
      const waiter = this.#waiter;
      this.#waiter = null;
      waiter.cleanup();
      waiter.reject(this.#ended);
    }
  }

  #overflow(): void {
    const error = new BoundedInboxOverflowError();
    this.#ended = error;
    this.#sink = null;
    this.#queue.length = 0;
    this.#queuedBytes = 0;
    this.#socket.off("message", this.#onMessage);
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    if (this.#waiter) {
      const waiter = this.#waiter;
      this.#waiter = null;
      waiter.cleanup();
      waiter.reject(error);
    }
    if (this.#socket.readyState === WebSocket.OPEN) {
      this.#socket.close(1009, this.#overflowCloseReason);
    } else if (this.#socket.readyState === WebSocket.CONNECTING) {
      this.#socket.terminate();
    }
  }

  #end(error: Error): void {
    if (this.#ended) return;
    this.#ended = error;
    if (this.#waiter) {
      const waiter = this.#waiter;
      this.#waiter = null;
      waiter.cleanup();
      waiter.reject(error);
    }
  }
}
