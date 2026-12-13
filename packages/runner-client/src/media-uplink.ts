/**
 * One producing module's persistent binary media uplink (`/internal/v1/media`): a Runner keeps one
 * for its browser module and one for its integrations module (Mac window pictures), and the
 * standalone Browser Runtime relay keeps one for its browser.
 *
 * Bridges binary 40-byte `media-wire` records from local producers directly
 * to the Host's `MediaHub`:
 * - On Team Desktop deployments: receives raw binary records directly from
 *   Electron Encoder Web Workers over `MessagePortMain` (one structured-clone
 *   hop, zero JSON/base64, bypassing the local Browser Runtime WebSocket).
 * - On Personal Desktop & headless Linux runtimes: receives raw binary records
 *   from the runtime's token-authenticated `/v1/media` pipe (`setRuntimeMediaPipe`)
 *   or local `TabStream` producers (`registerLocalStream`).
 *
 * Incoming Host `ACK`, `KEYREQ`, and `RATE` records are routed in O(1) by
 * `u32 stream` straight back to the owning producer port/callback.
 */

import {
  MEDIA_MAX_MESSAGE_BYTES,
  MediaRecordType,
  encodeControlRecord,
  encodeKeyReqRecord,
  isKeyFrame,
  peekMediaRecord,
  readFrameHeader,
} from "@opensteer/media";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import WebSocket from "ws";
import type { LocalBrowserRuntimeBridge } from "./browser-bridge.js";
import { createHostTransport, type HostTransport } from "./host-transport.js";
import type { RunnerTransportPolicy } from "./transport.js";

const softUplinkBufferedBytes = 2 * 1_024 * 1_024;
const maxUplinkBufferedBytes = 8 * 1_024 * 1_024;
const reconnectBaseMs = 250;
const reconnectMaxMs = 2_000;
const ticketWatchdogMs = 10_000;
const runtimePipeRetryMs = 500;
const runtimePipeRetryMaxMs = 5_000;

/** A Browser Runtime's `/v1/media` pipe, from `LocalBrowserRuntimeBridge.openMediaPipe`. */
export interface RuntimeMediaPipe {
  readonly send: (record: Uint8Array) => void;
  readonly close: () => void;
}

/** Minimal MessagePort contract satisfied by both Electron `MessagePortMain` and Node/test ports. */
export interface MediaMessagePort {
  on(event: "message", listener: (event: { readonly data: unknown }) => void): void;
  on(event: "close", listener: () => void): void;
  postMessage(message: unknown): void;
  start?(): void;
  close?(): void;
}

export interface MediaUplinkOptions {
  readonly transport: RunnerTransportPolicy;
  readonly hostTransport?: HostTransport | undefined;
  readonly requestTicket: () => Promise<void>;
  readonly path?: string;
  readonly onLog?: (event: string, fields?: Readonly<Record<string, unknown>>) => void;
}

interface AttachedStream {
  readonly stream: number;
  readonly onHostControl: (record: Uint8Array) => void;
  readonly dispose: () => void;
}

export class MediaUplink {
  readonly #hostTransport: HostTransport;
  readonly #requestTicket: () => Promise<void>;
  readonly #path: string;
  readonly #onLog: MediaUplinkOptions["onLog"];

  readonly #streams = new Map<number, AttachedStream>();
  readonly #refreshPorts = new Set<number>();
  readonly #pipeNeedsKey = new Set<number>();
  readonly #refreshPipeStreams = new Set<number>();
  #runtimePipe: RuntimeMediaPipe | null = null;
  #socket: WebSocket | null = null;
  #connecting = false;
  #active = false;
  #reconnectAttempts = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #ticketWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  #generation = 0;
  readonly #disconnectListeners = new Set<() => void>();

  constructor(options: MediaUplinkOptions) {
    this.#hostTransport = options.hostTransport ?? createHostTransport(options.transport);
    this.#requestTicket = options.requestTicket;
    this.#path = options.path ?? "/internal/v1/media";
    this.#onLog = options.onLog;
  }

  get connected(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  get activeStreamCount(): number {
    return this.#streams.size;
  }

  /** Called when the owning module attaches; enables automatic reconnect. */
  activate(): void {
    this.#active = true;
    this.#reconnectAttempts = 0;
  }

  /**
   * Asks for a ticket now, for a module whose Home does not send one unasked, with the same
   * watchdog and backoff as a reconnect when none arrives.
   */
  requestTicket(): void {
    if (!this.#active || this.connected || this.#connecting) return;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#sendTicketRequest();
  }

  /**
   * Hears every loss of the current connection: closed, replaced or deactivated. The Home
   * restarts a producer's streams on its next connection, so nothing sent for a stream before
   * the loss continues on the next one.
   */
  onDisconnected(listener: () => void): () => void {
    this.#disconnectListeners.add(listener);
    return () => {
      this.#disconnectListeners.delete(listener);
    };
  }

  /** Called when the owning module detaches or Runner shuts down. */
  deactivate(): void {
    this.#active = false;
    this.#generation += 1;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#clearTicketWatchdog();
    this.#closeSocket(1000, "Media module detached");
    this.#runtimePipe?.close();
    this.#runtimePipe = null;
    for (const entry of Array.from(this.#streams.values())) {
      entry.dispose();
    }
    this.#streams.clear();
  }

  /** Connects `/internal/v1/media` using a fresh single-use Host-issued ticket. */
  async connectWithTicket(ticket: string): Promise<void> {
    if (!this.#active) return;
    const gen = ++this.#generation;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#clearTicketWatchdog();
    this.#closeSocket(1000, "Replacing media uplink");
    this.#connecting = true;
    try {
      if (!this.#active || gen !== this.#generation) return;

      const ws = this.#hostTransport.webSocket(this.#path, {
        headers: { authorization: `Bearer ${ticket}` },
        maxPayload: MEDIA_MAX_MESSAGE_BYTES,
      });
      this.#socket = ws;

      ws.once("open", () => {
        if (this.#socket !== ws || !this.#active) {
          ws.close(1000, "Superseded");
          return;
        }
        this.#connecting = false;
        this.#reconnectAttempts = 0;
        // Ask every already-attached producer for a fresh CONFIG + keyframe on reconnect.
        for (const entry of this.#streams.values()) {
          entry.onHostControl(encodeKeyReqRecord(entry.stream, 0));
        }
      });

      ws.on("message", (raw, binary) => {
        if (this.#socket !== ws || !binary) return;
        const view = rawDataBuffer(raw);
        let stream: number;
        try {
          stream = peekMediaRecord(view).stream;
        } catch {
          return;
        }
        // Copy to an exact-size Uint8Array so structured-cloning across MessagePort
        // never clones Node/ws's pooled receive slab for a 16-byte ACK.
        const exact = new Uint8Array(view.byteLength);
        exact.set(view);
        const entry = this.#streams.get(stream);
        if (entry) entry.onHostControl(exact);
        else this.#runtimePipe?.send(exact);
      });

      const onLost = () => {
        if (this.#socket !== ws) return;
        this.#socket = null;
        this.#connecting = false;
        this.#notifyDisconnected();
        this.#scheduleReconnect();
      };
      ws.once("close", onLost);
      ws.once("error", onLost);
    } catch (error) {
      if (gen === this.#generation) {
        this.#connecting = false;
        this.#onLog?.("runner.media-uplink.connect-failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        this.#scheduleReconnect();
      }
    }
  }

  /**
   * Attaches a direct Electron `MessagePortMain` from an Encoder Web Worker
   * bound to Host handle `stream`. Enforces that records emitted on `port`
   * match `stream` so a worker can never spoof another stream handle.
   */
  attachStreamPort(stream: number, port: MediaMessagePort): void {
    this.#streams.get(stream)?.dispose();
    this.#pipeNeedsKey.delete(stream);
    this.#refreshPipeStreams.delete(stream);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.#refreshPorts.delete(stream);
      if (this.#streams.get(stream)?.dispose === dispose) {
        this.#streams.delete(stream);
      }
      // Explicitly notify the Encoder Worker before closing the port so Chromium
      // never leaves an orphaned capture/worker running when the uplink detaches.
      try {
        port.postMessage(
          encodeControlRecord({
            type: MediaRecordType.CLOSE,
            stream,
            body: { reason: "uplink-closed" },
          }),
        );
      } catch {
        // Port already closed.
      }
      try {
        port.close?.();
      } catch {
        // Port already closed.
      }
    };
    this.#streams.set(stream, {
      stream,
      onHostControl: (record) => {
        try {
          port.postMessage(record);
        } catch {
          dispose();
        }
      },
      dispose,
    });
    let needsKey = false;
    port.on("message", (event) => {
      const raw = asUint8Array(event.data);
      if (!raw || disposed) return;
      let type;
      try {
        const header = peekMediaRecord(raw);
        if (header.stream !== stream) return;
        type = header.type;
        if (needsKey && type === MediaRecordType.FRAME) {
          if (!isKeyFrame(readFrameHeader(raw))) return;
          this.#refreshPorts.delete(stream);
          needsKey = false;
        }
      } catch {
        return;
      }
      // Unlike local callers, a port cannot see sendRecord's return value. A
      // dropped reference also leaves the worker waiting on unpayable credit.
      if (!this.sendRecord(raw) && type === MediaRecordType.FRAME && this.connected) {
        needsKey = true;
        this.#refreshPorts.add(stream);
      }
    });
    port.on("close", dispose);
    port.start?.();
    if (this.connected) {
      // Trigger immediate first-frame / config push if worker is already ready.
      try {
        port.postMessage(encodeKeyReqRecord(stream, 0));
      } catch {
        dispose();
      }
    }
  }

  /**
   * Attaches the local Browser Runtime's loopback `/v1/media` pipe (used by
   * headless Linux / Cloud Computer Playwright CDP JPEG streams). Streams bound
   * directly via `attachStreamPort` take precedence by stream ID.
   */
  setRuntimeMediaPipe(pipe: RuntimeMediaPipe | null): void {
    if (this.#runtimePipe && this.#runtimePipe !== pipe) {
      this.#runtimePipe.close();
    }
    if (this.#runtimePipe !== pipe) {
      this.#pipeNeedsKey.clear();
      this.#refreshPipeStreams.clear();
    }
    this.#runtimePipe = pipe;
  }

  /** Registers an in-process or local-runtime producer stream (e.g. Linux Playwright JPEG). */
  registerLocalStream(stream: number, onHostControl: (record: Uint8Array) => void): () => void {
    this.#streams.get(stream)?.dispose();
    this.#pipeNeedsKey.delete(stream);
    this.#refreshPipeStreams.delete(stream);
    const dispose = () => {
      if (this.#streams.get(stream)?.dispose === dispose) {
        this.#streams.delete(stream);
      }
    };
    this.#streams.set(stream, { stream, onHostControl, dispose });
    return dispose;
  }

  /** Sends one raw 40B-framed binary media record directly to the Host. */
  sendRecord(record: Uint8Array): boolean {
    const ws = this.#socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    let header: ReturnType<typeof peekMediaRecord> | null = null;
    const peek = () => {
      header ??= peekMediaRecord(record);
      return header;
    };
    if (this.#pipeNeedsKey.size > 0) {
      try {
        const h = peek();
        if (this.#pipeNeedsKey.has(h.stream)) {
          if (h.type === MediaRecordType.FRAME) {
            if (!isKeyFrame(readFrameHeader(record))) return false;
            this.#pipeNeedsKey.delete(h.stream);
            this.#refreshPipeStreams.delete(h.stream);
          } else if (h.type === MediaRecordType.CLOSE) {
            this.#pipeNeedsKey.delete(h.stream);
            this.#refreshPipeStreams.delete(h.stream);
          }
        }
      } catch {
        return false;
      }
    }
    const buffered = ws.bufferedAmount;
    if (buffered > softUplinkBufferedBytes) {
      try {
        const h = peek();
        if (h.type === MediaRecordType.FRAME && !isKeyFrame(readFrameHeader(record))) {
          if (this.#runtimePipe !== null && !this.#streams.has(h.stream)) {
            this.#pipeNeedsKey.add(h.stream);
            this.#refreshPipeStreams.add(h.stream);
          }
          return false;
        }
      } catch {
        return false;
      }
    }
    if (buffered + record.byteLength > maxUplinkBufferedBytes) {
      ws.close(1013, "Media uplink buffer exceeded");
      return false;
    }
    ws.send(record, { binary: true }, (error) => {
      if (error && ws.readyState === WebSocket.OPEN) {
        ws.close(1013, "Media uplink send failed");
      } else if (
        (this.#refreshPorts.size > 0 || this.#refreshPipeStreams.size > 0) &&
        ws.readyState === WebSocket.OPEN &&
        ws === this.#socket &&
        ws.bufferedAmount <= softUplinkBufferedBytes
      ) {
        for (const stream of this.#refreshPorts) {
          this.#refreshPorts.delete(stream);
          this.#streams.get(stream)?.onHostControl(encodeKeyReqRecord(stream, 0));
        }
        for (const stream of this.#refreshPipeStreams) {
          this.#refreshPipeStreams.delete(stream);
          if (!this.#streams.has(stream)) {
            this.#runtimePipe?.send(encodeKeyReqRecord(stream, 0));
          }
        }
      }
    });
    return true;
  }

  #closeSocket(code: number, reason: string): void {
    const ws = this.#socket;
    this.#socket = null;
    this.#connecting = false;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.close(code, reason);
    }
    if (ws) this.#notifyDisconnected();
  }

  #notifyDisconnected(): void {
    this.#refreshPorts.clear();
    this.#pipeNeedsKey.clear();
    this.#refreshPipeStreams.clear();
    for (const listener of Array.from(this.#disconnectListeners)) {
      try {
        listener();
      } catch {
        // A listener's failure never interrupts the uplink's own teardown.
      }
    }
  }

  #clearTicketWatchdog(): void {
    if (this.#ticketWatchdogTimer !== null) {
      clearTimeout(this.#ticketWatchdogTimer);
      this.#ticketWatchdogTimer = null;
    }
  }

  #scheduleReconnect(): void {
    if (!this.#active || this.#connecting || this.#reconnectTimer) return;
    const delay = Math.min(
      reconnectMaxMs,
      reconnectBaseMs * 2 ** Math.min(this.#reconnectAttempts, 4),
    );
    this.#reconnectAttempts += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (!this.#active) return;
      this.#sendTicketRequest();
    }, delay);
    this.#reconnectTimer.unref();
  }

  #sendTicketRequest(): void {
    this.#clearTicketWatchdog();
    // If `requestTicket()` resolves without a ticket ever arriving, retry automatically.
    this.#ticketWatchdogTimer = setTimeout(() => {
      this.#ticketWatchdogTimer = null;
      if (this.#active && !this.connected && !this.#connecting) {
        this.#scheduleReconnect();
      }
    }, ticketWatchdogMs);
    this.#ticketWatchdogTimer.unref();
    void this.#requestTicket().catch(() => {
      this.#clearTicketWatchdog();
      this.#scheduleReconnect();
    });
  }
}

/**
 * Keeps a Browser Runtime's `/v1/media` pipe open for whoever carries its pictures (a Runner's
 * `MediaUplink`, or a Home's `MediaHub` for a pool guest): opened now, and again with bounded
 * backoff whenever it closes or cannot be opened, until `close`. `onPipe` hears each pipe as it
 * opens and `null` once it is gone. While `ready` says no (a parked pool guest), nothing is
 * opened and no backoff is spent. `reopen` ends the current pipe as if it had closed, so a
 * carrier that ends one connection (a record it could not read) gets a fresh one.
 */
export function keepRuntimeMediaPipe(input: {
  readonly bridge: Pick<LocalBrowserRuntimeBridge, "openMediaPipe">;
  readonly onPipe: (pipe: RuntimeMediaPipe | null) => void;
  readonly onRecord: (record: Uint8Array) => void;
  readonly ready?: () => boolean;
}): { close(): void; reopen(): void } {
  let closed = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let current: RuntimeMediaPipe | undefined;

  const openAfter = (delayMs: number) => {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      open();
    }, delayMs);
    timer.unref();
  };
  const retry = () =>
    openAfter(Math.min(runtimePipeRetryMaxMs, runtimePipeRetryMs * 2 ** Math.min(failures++, 4)));
  const open = () => {
    if (closed) return;
    if (input.ready && !input.ready()) {
      openAfter(runtimePipeRetryMs);
      return;
    }
    let pipe: RuntimeMediaPipe | undefined;
    void input.bridge
      .openMediaPipe({
        onRecord: (record) => {
          if (pipe && current === pipe) input.onRecord(record);
        },
        onClose: () => {
          if (!pipe || current !== pipe) return;
          current = undefined;
          input.onPipe(null);
          retry();
        },
      })
      .then((opened) => {
        if (closed) {
          opened.close();
          return;
        }
        pipe = opened;
        current = opened;
        failures = 0;
        input.onPipe(opened);
      }, retry);
  };
  open();
  return {
    close: () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      const pipe = current;
      current = undefined;
      if (!pipe) return;
      input.onPipe(null);
      pipe.close();
    },
    reopen: () => {
      const pipe = current;
      if (closed || !pipe) return;
      current = undefined;
      input.onPipe(null);
      pipe.close();
      retry();
    },
  };
}

function asUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}
