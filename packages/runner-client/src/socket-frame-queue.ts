import type WebSocket from "ws";
import type { RawData } from "ws";

export interface QueuedSocketFrame {
  readonly data: Buffer;
  readonly isBinary: boolean;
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
  readonly #queue: QueuedSocketFrame[] = [];
  #waiter: {
    readonly resolve: (frame: QueuedSocketFrame) => void;
    readonly reject: (error: Error) => void;
    readonly cleanup: () => void;
  } | null = null;
  #sink: ((frame: QueuedSocketFrame) => void) | null = null;
  #ended: Error | null = null;

  readonly #onMessage = (raw: RawData, isBinary: boolean): void => {
    const frame: QueuedSocketFrame = { data: rawBuffer(raw), isBinary };
    if (this.#sink) {
      this.#sink(frame);
      return;
    }
    if (this.#waiter) {
      const waiter = this.#waiter;
      this.#waiter = null;
      waiter.cleanup();
      waiter.resolve(frame);
      return;
    }
    this.#queue.push(frame);
  };

  readonly #onClose = (): void => {
    this.#end(new Error(this.#closeMessage));
  };

  readonly #onError = (error: unknown): void => {
    this.#end(error instanceof Error ? error : new Error("The socket failed"));
  };

  constructor(socket: WebSocket, closeMessage = "The socket closed during the handshake") {
    this.#socket = socket;
    this.#closeMessage = closeMessage;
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
    if (this.#sink) {
      return Promise.reject(new Error("Socket frame queue already switched to live dispatch"));
    }
    if (this.#waiter) {
      return Promise.reject(new Error("Socket frame queue already has a pending reader"));
    }
    const buffered = this.#queue.shift();
    if (buffered) return Promise.resolve(buffered);
    if (this.#ended) return Promise.reject(this.#ended);
    if (signal.aborted) return Promise.reject(new Error(abortMessage));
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
    this.#sink = sink;
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    while (this.#queue.length > 0 && this.#sink === sink) {
      const frame = this.#queue.shift()!;
      sink(frame);
    }
  }

  dispose(): void {
    this.#sink = null;
    this.#queue.length = 0;
    this.#socket.off("message", this.#onMessage);
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    if (this.#waiter) {
      const waiter = this.#waiter;
      this.#waiter = null;
      waiter.cleanup();
      waiter.reject(new Error("Socket frame queue disposed"));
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

export function rawBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}
