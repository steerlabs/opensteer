/**
 * Transport-agnostic multiplexed `/v1/media` viewer client.
 *
 * Works identically inside:
 * - Web browsers / Web Workers (over a native WebSocket to `/v1/media`)
 * - Electron Desktop Renderer Workers (over a `MessagePort` piped from
 *   Desktop Main's `HostTransport`)
 * - Unit tests (over any in-memory binary transport)
 *
 * Key properties:
 * - One client for every picture: a browser tab (`{ kind: "browser" }`) or a display — a Mac
 *   window or phone screen named by a task's session, a person's owner view or a person's open
 *   tab (`{ kind: "display", source }`).
 * - Client-side fan-out: local views of the same target (e.g. a viewfinder thumbnail + main
 *   viewport) share ONE Host subscription (`requestId`) so detaching one never orphans the other.
 * - Aliases: the Home may answer a SUBSCRIBE with OPEN on a stream handle this link already has
 *   open (another target that reaches the same exact capture). The new subscription becomes
 *   another consumer of that handle: the handle's frames, CONFIG, STATE and poster reach every
 *   consumer, each frame is acknowledged once, after every view finished or skipped it, a CLOSE
 *   `{ requestId }` ends only that consumer, and the handle's state goes with its last consumer.
 * - Each local view gets one state: `connecting | live | protected(reason) | failed(reason)` and
 *   whether it is stale. A view is stale until a frame received on the current Host subscription
 *   has been decoded by that view; CONFIG, STATE and posters never count, whatever order they
 *   arrive in. `protected` is no error: the producer withholds a picture it could take, so views
 *   clear theirs, and nothing is retried.
 * - Before its first decoded frame a view asks for a keyframe at 1 s and fails with `no-picture`
 *   at 6 s if the Host has said nothing. After it, no watchdog.
 * - Resubscribes with bounded backoff on a `CLOSE` the Host marks `tryAgain`. A view joining a
 *   failed subscription subscribes it again: remounting a view is its Retry.
 */

import {
  MediaRecordType,
  MediaWireVersionError,
  decodeMediaRecord,
  encodeAckRecord,
  encodeControlRecord,
  encodeKeyReqRecord,
  encodeRateRecord,
  peekMediaRecord,
  readFrameHeader,
  readPosterRecord,
  type MediaConfigBody,
  type MediaFrameHeader,
  type MediaPosterHeader,
  type MediaStateBody,
  type MediaSubscribeTarget,
} from "@opensteer/media";

export type { MediaDisplaySource, MediaSubscribeTarget } from "@opensteer/media";

export interface BinaryMediaTransport {
  readonly readyState: "connecting" | "open" | "closed";
  send(record: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface BinaryMediaTransportCallbacks {
  onOpen(): void;
  onMessage(record: Uint8Array): void;
  onClose(code: number, reason: string): void;
}

export type BinaryMediaTransportFactory = (
  callbacks: BinaryMediaTransportCallbacks,
) => BinaryMediaTransport;

export type MediaViewPhase = "connecting" | "live" | "protected" | "failed";

/** Everything a view needs to say about its subscription. */
export interface MediaViewState {
  readonly phase: MediaViewPhase;
  /**
   * Why it is `failed` (`no-picture`, `asleep`, `update-required`, or the Host's reason) or
   * `protected` (the Host's reason: `minimized`, `locked-screen`, …).
   */
  readonly reason?: string;
  /** No frame received on this subscription has been decoded yet. */
  readonly stale: boolean;
}

export interface MediaSubscriptionCallbacks {
  onState?(state: MediaViewState): void;
  /** The Host subscription changed. Discard work queued for its previous pictures. */
  onReset?(): void;
  onConfig?(config: MediaConfigBody): void;
  onFrame?(header: MediaFrameHeader, payload: Uint8Array): void;
  onPoster?(header: MediaPosterHeader, payload: Uint8Array): void;
}

export interface MediaSubscriptionRequest {
  readonly target: MediaSubscribeTarget;
  readonly mode: "control" | "watch";
  /** The long side the view shows now, in device pixels. */
  readonly viewLongSide: number;
  readonly callbacks: MediaSubscriptionCallbacks;
}

export interface MediaSubscriptionHandle {
  readonly requestId: string;
  readonly stream: number | null;
  /** Return transport credit through this frame when it leaves the decode queue or is dropped. */
  acknowledged(header: MediaFrameHeader): void;
  /** Report picture output for a delivered frame. Also returns any remaining credit through it. */
  decoded(header: MediaFrameHeader): void;
  /** The decoder lost its reference picture. */
  requestKeyframe(): void;
  setViewLongSide(longSide: number): void;
  unsubscribe(): void;
}

export interface MediaLinkClientOptions {
  /** The largest picture this device decodes, sent as `SUBSCRIBE.maxLongSide`. */
  readonly maxLongSide: number;
  readonly autoReconnect?: boolean;
  /** Keep an idle media WebSocket warm briefly across tab switches / New Tab searches. */
  readonly idleDisconnectMs?: number;
}

/**
 * The one key of a media target on a link: local views of equal keys share one Host
 * subscription. A display target is keyed by its source as the Home keys it
 * (`displaySourceKey` in `@opensteer/protocol`), without pulling the protocol into a worker.
 */
export function mediaTargetKey(target: MediaSubscribeTarget): string {
  if (target.kind === "browser") return `${target.sessionId}:${target.surfaceId}`;
  const source = target.source;
  switch (source.kind) {
    case "task-session":
      return `display:task:${source.sessionId}:${source.appKey ?? "phone"}`;
    case "owner-view":
      return `display:owner:${source.viewId}:${source.generation}`;
    case "tab":
      return `display:tab:${source.tabId}`;
  }
}

interface FramePosition {
  readonly stream: number;
  readonly epoch: number;
  readonly sequence: number;
}

interface LocalSubscriber {
  readonly id: string;
  readonly channel: SharedStreamChannel;
  readonly mode: "control" | "watch";
  readonly callbacks: MediaSubscriptionCallbacks;
  viewLongSide: number;
  lastAck: { readonly epoch: number; readonly sequence: number } | null;
  /** The first frame handed to this view since OPEN or since the picture was withheld. */
  firstFrame: FramePosition | null;
  stale: boolean;
  /** The 6 s watchdog fired without the Host saying anything. */
  noPicture: boolean;
  watchdog: {
    keyframe: ReturnType<typeof setTimeout> | null;
    fail: ReturnType<typeof setTimeout> | null;
  } | null;
  emitted: MediaViewState | null;
  closed: boolean;
}

/** One target's Host subscription (one `requestId`), shared by its local views. */
interface SharedStreamChannel {
  readonly key: string;
  readonly target: MediaSubscribeTarget;
  readonly subscribers: Set<LocalSubscriber>;
  requestId: string;
  /** The stream handle the Home opened this subscription on, shared with its aliases. */
  handle: StreamHandle | null;
  phase: MediaViewPhase;
  reason: string | undefined;
  subscribedMode: "control" | "watch" | null;
  subscribedViewLongSide: number;
  resubscribeTimer: ReturnType<typeof setTimeout> | null;
  resubscribeAttempts: number;
  subscribedOnTransport: BinaryMediaTransport | null;
  closed: boolean;
}

/** One stream handle on this link: what every subscription opened on it shares. */
interface StreamHandle {
  readonly stream: number;
  readonly channels: Set<SharedStreamChannel>;
  config: MediaConfigBody | null;
  poster: { readonly header: MediaPosterHeader; readonly payload: Uint8Array } | null;
  /** The Host's latest STATE, as a view reads it. */
  state: { readonly phase: MediaViewPhase; readonly reason: string | undefined } | null;
  /** The newest frame acknowledged on this handle: each frame is acknowledged once. */
  acknowledged: { readonly epoch: number; readonly sequence: number } | null;
  lastFrame: MediaFrameHeader | null;
  sentViewLongSide: number;
}

const reconnectBaseMs = 250;
const reconnectMaxMs = 4_000;
const keyframeAfterMs = 1_000;
const noPictureAfterMs = 6_000;
const updateRequiredCloseCode = 4010;
const updateRequiredReason = "update-required";

function compareEpochSeq(
  a: { epoch: number; sequence: number },
  b: { epoch: number; sequence: number },
): number {
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;
  return a.sequence - b.sequence;
}

/** The Host's STATE as views read it: asleep is a failure a view names, never retried. */
function viewPhaseOf(state: MediaStateBody): {
  readonly phase: MediaViewPhase;
  readonly reason: string | undefined;
} {
  switch (state.state) {
    case "starting":
      return { phase: "connecting", reason: undefined };
    case "live":
      return { phase: "live", reason: undefined };
    case "asleep":
      return { phase: "failed", reason: "asleep" };
    case "protected":
      return { phase: "protected", reason: state.reason ?? "protected" };
    case "failed":
      return { phase: "failed", reason: state.reason ?? "failed" };
  }
}

export class MediaLinkClient {
  readonly #connect: BinaryMediaTransportFactory;
  readonly #maxLongSide: number;
  readonly #autoReconnect: boolean;
  readonly #idleDisconnectMs: number;
  readonly #channelsByKey = new Map<string, SharedStreamChannel>();
  readonly #channelsByRequest = new Map<string, SharedStreamChannel>();
  readonly #handles = new Map<number, StreamHandle>();

  readonly #preconnects = new Set<() => void>();
  #transport: BinaryMediaTransport | null = null;
  #nextId = 1;
  #reconnectAttempts = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #paused = false;
  #disposed = false;
  #updateRequired = false;

  constructor(connect: BinaryMediaTransportFactory, options: MediaLinkClientOptions) {
    this.#connect = connect;
    this.#maxLongSide = Math.round(options.maxLongSide);
    this.#autoReconnect = options.autoReconnect ?? true;
    this.#idleDisconnectMs = Math.max(0, Math.round(options.idleDisconnectMs ?? 0));
  }

  get subscriptionCount(): number {
    let total = 0;
    for (const ch of this.#channelsByKey.values()) {
      total += ch.subscribers.size;
    }
    return total;
  }

  /** A short hold on the authenticated transport alone. No target or viewer is created. */
  preconnect(onEnd?: () => void): () => void {
    if (this.#disposed || this.#paused || this.#updateRequired) {
      if (onEnd) queueMicrotask(onEnd);
      return () => {};
    }
    this.#ensureConnected();
    const release = () => {
      if (!this.#preconnects.delete(release)) return;
      clearTimeout(timer);
      onEnd?.();
      if (!this.#preconnects.size && !this.#channelsByKey.size && this.#idleTimer === null)
        this.#disconnectIdle();
    };
    const timer = setTimeout(release, 15_000);
    this.#preconnects.add(release);
    return release;
  }

  #endPreconnects(): void {
    for (const release of this.#preconnects) release();
  }

  subscribe(request: MediaSubscriptionRequest): MediaSubscriptionHandle {
    if (this.#disposed) {
      throw new Error("MediaLinkClient is disposed.");
    }
    this.#clearIdleTimer();
    const key = mediaTargetKey(request.target);
    let channel = this.#channelsByKey.get(key);
    const createdChannel = !channel;

    if (!channel) {
      const requestId = `req_${this.#nextId++}`;
      channel = {
        key,
        target: request.target,
        subscribers: new Set(),
        requestId,
        handle: null,
        phase: this.#updateRequired ? "failed" : "connecting",
        reason: this.#updateRequired ? updateRequiredReason : undefined,
        subscribedMode: null,
        subscribedViewLongSide: Math.round(request.viewLongSide),
        resubscribeTimer: null,
        resubscribeAttempts: 0,
        subscribedOnTransport: null,
        closed: false,
      };
      this.#channelsByKey.set(key, channel);
      this.#channelsByRequest.set(requestId, channel);
    }

    const local: LocalSubscriber = {
      id: `sub_${this.#nextId++}`,
      channel,
      mode: request.mode,
      callbacks: request.callbacks,
      viewLongSide: Math.round(request.viewLongSide),
      lastAck: channel.handle?.lastFrame ?? null,
      firstFrame: null,
      stale: true,
      noPicture: false,
      watchdog: null,
      emitted: null,
      closed: false,
    };
    channel.subscribers.add(local);
    this.#publish(local);
    this.#syncWatchdog(local);

    if (!createdChannel) {
      if (channel.handle) this.#replay(channel.handle, local);
      const modeChanged =
        channel.subscribedMode !== null && this.#effectiveMode(channel) !== channel.subscribedMode;
      if (channel.phase === "failed" && !this.#updateRequired) {
        this.#retry(channel);
      } else if (modeChanged && this.#canSend()) {
        this.#resubscribeInPlace(channel);
      } else {
        this.#syncRate(channel);
        // The joining view has no reference picture: one keyframe paints it.
        if (channel.handle && channel.phase === "live") this.#sendKeyRequest(channel.handle);
      }
    } else if (!this.#updateRequired && !this.#paused) {
      this.#ensureConnected();
      if (this.#transport?.readyState === "open") {
        this.#sendSubscribe(channel);
      }
    }

    return {
      requestId: local.id,
      get stream() {
        return channel.handle?.stream ?? null;
      },
      acknowledged: (header) => this.#acknowledge(local, header),
      decoded: (header) => {
        if (
          !local.closed &&
          local.stale &&
          channel.phase !== "protected" &&
          this.#onCurrentSubscription(local, header)
        ) {
          local.stale = false;
          local.noPicture = false;
          this.#syncWatchdog(local);
          this.#publish(local);
        }
        this.#acknowledge(local, header);
      },
      requestKeyframe: () => {
        if (local.closed || !channel.handle) return;
        // An explicit decoder recovery supersedes this OPEN's first-picture request.
        if (local.watchdog?.keyframe != null) clearTimeout(local.watchdog.keyframe);
        this.#sendKeyRequest(channel.handle);
      },
      setViewLongSide: (longSide) => {
        if (local.closed || longSide <= 0) return;
        local.viewLongSide = Math.round(longSide);
        this.#syncRate(channel);
      },
      unsubscribe: () => {
        if (local.closed) return;
        local.closed = true;
        this.#disarmWatchdog(local);
        channel.subscribers.delete(local);
        if (channel.subscribers.size > 0) {
          const modeChanged =
            channel.subscribedMode !== null &&
            this.#effectiveMode(channel) !== channel.subscribedMode;
          if (modeChanged && this.#canSend()) {
            this.#resubscribeInPlace(channel);
          } else {
            this.#syncRate(channel);
            // Release any acknowledgement the departed view was holding back.
            if (channel.handle) this.#flushAck(channel.handle);
          }
          return;
        }

        // Last local subscriber detached: end this Host subscription (and only it) cleanly.
        channel.closed = true;
        this.#clearResubscribeTimer(channel);
        this.#channelsByKey.delete(channel.key);
        this.#channelsByRequest.delete(channel.requestId);
        if (this.#canSend()) this.#sendUnsubscribe(channel);
        this.#detach(channel);
        if (this.#channelsByKey.size === 0) {
          this.#scheduleIdleDisconnect();
        }
      },
    };
  }

  /** Suspends all streams (e.g. app backgrounded past grace): every Host subscription ends. */
  pause(): void {
    if (this.#disposed || this.#paused) return;
    this.#paused = true;
    this.#endPreconnects();
    for (const ch of this.#channelsByKey.values()) {
      this.#clearResubscribeTimer(ch);
      this.#endHostSubscription(ch);
      if (!this.#updateRequired) this.#setPhase(ch, "connecting");
    }
    this.#disconnectIdle();
  }

  /** Resumes suspended streams immediately; each view asks for its picture again. */
  resume(): void {
    if (this.#disposed || !this.#paused) return;
    this.#paused = false;
    if (this.#updateRequired || this.#channelsByKey.size === 0) return;
    for (const ch of this.#channelsByKey.values()) {
      for (const sub of ch.subscribers) this.#syncWatchdog(sub);
    }
    this.#reconnectAttempts = 0;
    this.#ensureConnected();
  }

  /** Forces an immediate reconnect (e.g. after network change or tab wake). */
  reconnect(): void {
    if (this.#disposed || this.#updateRequired || this.#paused) return;
    if (!this.#channelsByKey.size && !this.#preconnects.size) return this.#disconnectIdle();
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#clearIdleTimer();
    this.#reconnectAttempts = 0;
    this.#transport?.close(1000, "Reconnect requested");
    this.#transport = null;
    for (const ch of this.#channelsByKey.values()) {
      this.#clearResubscribeTimer(ch);
      this.#endHostSubscription(ch);
      this.#setPhase(ch, "connecting");
    }
    this.#handles.clear();
    this.#ensureConnected();
  }

  /** Reconnects immediately if currently disconnected (no-op if already open). */
  nudgeReconnect(): void {
    if (
      this.#disposed ||
      this.#updateRequired ||
      this.#paused ||
      this.#channelsByKey.size === 0 ||
      this.#transport?.readyState === "open"
    ) {
      return;
    }
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#clearIdleTimer();
    this.#reconnectAttempts = 0;
    if (this.#transport === null) {
      this.#ensureConnected();
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#endPreconnects();
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#clearIdleTimer();
    this.#transport?.close(1000, "Client disposed");
    this.#transport = null;
    for (const ch of this.#channelsByKey.values()) {
      ch.closed = true;
      ch.handle = null;
      this.#clearResubscribeTimer(ch);
      for (const s of ch.subscribers) {
        s.closed = true;
        this.#disarmWatchdog(s);
      }
      ch.subscribers.clear();
    }
    this.#channelsByKey.clear();
    this.#channelsByRequest.clear();
    this.#handles.clear();
  }

  /** Asks the Host again for a subscription it reported failed. */
  #retry(ch: SharedStreamChannel): void {
    for (const sub of ch.subscribers) sub.noPicture = false;
    this.#setPhase(ch, "connecting");
    if (this.#paused) return;
    if (this.#canSend()) this.#resubscribeInPlace(ch);
    else this.#ensureConnected();
  }

  #canSend(): boolean {
    return !this.#updateRequired && !this.#paused && this.#transport?.readyState === "open";
  }

  #ensureConnected(): void {
    if (this.#disposed || this.#updateRequired || this.#paused || this.#transport !== null) return;
    const transport = this.#connect({
      onOpen: () => {
        if (this.#transport !== transport || this.#disposed) return;
        this.#reconnectAttempts = 0;
        for (const ch of this.#channelsByKey.values()) {
          if (!ch.closed && ch.subscribedOnTransport !== transport) {
            this.#clearResubscribeTimer(ch);
            this.#sendSubscribe(ch);
          }
        }
      },
      onMessage: (raw) => {
        if (this.#transport !== transport || this.#disposed) return;
        this.#onMessage(raw);
      },
      onClose: (code) => {
        if (this.#transport !== transport) return;
        this.#clearIdleTimer();
        this.#transport = null;
        this.#endPreconnects();
        if (code === updateRequiredCloseCode) {
          this.#requireUpdate();
          return;
        }
        for (const ch of this.#channelsByKey.values()) {
          this.#clearResubscribeTimer(ch);
          this.#endHostSubscription(ch);
          this.#setPhase(ch, "connecting");
        }
        this.#handles.clear();
        if (
          !this.#disposed &&
          !this.#paused &&
          this.#channelsByKey.size > 0 &&
          this.#autoReconnect
        ) {
          this.#scheduleReconnect();
        }
      },
    });
    this.#transport = transport;
  }

  #requireUpdate(): void {
    this.#updateRequired = true;
    this.#endPreconnects();
    for (const ch of this.#channelsByKey.values()) {
      this.#clearResubscribeTimer(ch);
      this.#endHostSubscription(ch);
      this.#setPhase(ch, "failed", updateRequiredReason);
    }
    this.#handles.clear();
  }

  #onMessage(raw: Uint8Array): void {
    let peek: ReturnType<typeof peekMediaRecord>;
    try {
      peek = peekMediaRecord(raw);
    } catch (error) {
      if (error instanceof MediaWireVersionError) {
        this.#transport?.close(updateRequiredCloseCode, "Unsupported media wire version");
        this.#transport = null;
        this.#requireUpdate();
      }
      return;
    }

    // Fast path: FRAME (zero JSON, zero payload copy), once to every consumer of the handle.
    if (peek.type === MediaRecordType.FRAME) {
      const handle = this.#handles.get(peek.stream);
      if (!handle) return;
      const header = readFrameHeader(raw);
      const payload = raw.subarray(40);
      handle.lastFrame = header;
      let consumed = false;
      for (const ch of handle.channels) {
        for (const sub of ch.subscribers) {
          if (sub.closed || !sub.callbacks.onFrame) continue;
          consumed = true;
          if (sub.firstFrame === null && ch.phase !== "protected") {
            sub.firstFrame = {
              stream: header.stream,
              epoch: header.epoch,
              sequence: header.sequence,
            };
          }
          sub.callbacks.onFrame(header, payload);
        }
      }
      if (!consumed) this.#flushAck(handle);
      return;
    }

    if (peek.type === MediaRecordType.POSTER) {
      const handle = this.#handles.get(peek.stream);
      if (!handle) return;
      const poster = readPosterRecord(raw);
      const posterCopy = poster.payload.slice();
      handle.poster = { header: poster.header, payload: posterCopy };
      for (const ch of handle.channels) {
        for (const sub of ch.subscribers) {
          if (!sub.closed) sub.callbacks.onPoster?.(poster.header, posterCopy);
        }
      }
      return;
    }

    const record = decodeMediaRecord(raw);
    switch (record.type) {
      case MediaRecordType.OPEN: {
        const ch =
          record.body.requestId === undefined
            ? undefined
            : this.#channelsByRequest.get(record.body.requestId);
        if (!ch || ch.closed) return;
        this.#attach(ch, record.stream);
        return;
      }
      case MediaRecordType.CONFIG: {
        const handle = this.#handles.get(record.stream);
        if (!handle) return;
        handle.config = record.body;
        for (const ch of handle.channels) {
          for (const sub of ch.subscribers) {
            if (!sub.closed) sub.callbacks.onConfig?.(record.body);
          }
        }
        return;
      }
      case MediaRecordType.STATE: {
        const handle = this.#handles.get(record.stream);
        if (!handle) return;
        const { phase, reason } = viewPhaseOf(record.body);
        handle.state = { phase, reason };
        // A protected picture leaves every screen: the poster and anything drawn before it.
        if (phase === "protected") handle.poster = null;
        for (const ch of handle.channels) {
          this.#setPhase(ch, phase, reason);
        }
        return;
      }
      case MediaRecordType.CLOSE: {
        // A CLOSE naming a request ends that consumer alone; one naming only a handle, all of it.
        const ended =
          record.body.requestId !== undefined
            ? [this.#channelsByRequest.get(record.body.requestId)]
            : [...(this.#handles.get(record.stream)?.channels ?? [])];
        for (const ch of ended) {
          if (!ch || ch.closed) continue;
          this.#endHostSubscription(ch);
          if (record.body.tryAgain === true && !this.#paused && !this.#disposed) {
            this.#setPhase(ch, "connecting");
            this.#scheduleResubscribe(ch);
          } else {
            this.#setPhase(ch, "failed", record.body.reason ?? "closed");
          }
        }
        return;
      }
      default:
        return;
    }
  }

  /**
   * The Home opened `ch`'s subscription on `stream`. Everything after OPEN belongs to this
   * subscription; nothing before it counts. A handle this link already has open makes `ch` an
   * alias: the handle's latest CONFIG, STATE and poster stand for it, since the Home sends this
   * link each payload once.
   */
  #attach(ch: SharedStreamChannel, stream: number): void {
    if (ch.handle !== null && ch.handle.stream !== stream) this.#detach(ch);
    ch.resubscribeAttempts = 0;
    if (ch.handle !== null) {
      this.#resetSubscription(ch);
      this.#flushAck(ch.handle);
      return;
    }
    let handle = this.#handles.get(stream);
    const alias = handle !== undefined;
    if (!handle) {
      handle = {
        stream,
        channels: new Set(),
        config: null,
        poster: null,
        state: null,
        acknowledged: null,
        lastFrame: null,
        sentViewLongSide: ch.subscribedViewLongSide,
      };
      this.#handles.set(stream, handle);
    }
    handle.channels.add(ch);
    ch.handle = handle;
    this.#resetSubscription(ch);
    if (alias) {
      if (handle.state) this.#setPhase(ch, handle.state.phase, handle.state.reason);
      for (const sub of ch.subscribers) this.#replay(handle, sub);
    }
    // A view that resized while the SUBSCRIBE was on its way, or an alias's larger view.
    this.#syncRate(ch);
    // The new consumer has no reference picture: one keyframe paints it.
    if (alias && handle.state?.phase === "live") this.#sendKeyRequest(handle);
  }

  /** `ch` stops consuming its handle; the handle's state goes with its last consumer. */
  #detach(ch: SharedStreamChannel): void {
    const handle = ch.handle;
    if (!handle) return;
    ch.handle = null;
    handle.channels.delete(ch);
    if (handle.channels.size === 0) {
      if (this.#handles.get(handle.stream) === handle) this.#handles.delete(handle.stream);
      return;
    }
    // The departed consumer no longer holds back an acknowledgement or the picture size.
    this.#flushAck(handle);
    this.#syncHandleRate(handle);
  }

  #replay(handle: StreamHandle, sub: LocalSubscriber): void {
    if (handle.config) sub.callbacks.onConfig?.(handle.config);
    if (handle.poster) sub.callbacks.onPoster?.(handle.poster.header, handle.poster.payload);
  }

  /** The channel's Host subscription ended: it subscribes again before it shows anything new. */
  #endHostSubscription(ch: SharedStreamChannel): void {
    this.#detach(ch);
    ch.subscribedMode = null;
    ch.subscribedOnTransport = null;
    this.#resetSubscription(ch);
  }

  #resetSubscription(ch: SharedStreamChannel): void {
    for (const sub of ch.subscribers) {
      sub.firstFrame = null;
      sub.lastAck = ch.handle?.lastFrame ?? null;
      sub.stale = true;
      if (sub.watchdog?.keyframe != null) {
        clearTimeout(sub.watchdog.keyframe);
        sub.watchdog.keyframe = null;
      }
      sub.callbacks.onReset?.();
      this.#syncWatchdog(sub);
      this.#publish(sub);
    }
  }

  /** Whether `header` belongs to the set of frames eligible to update the view's picture. */
  #onCurrentSubscription(sub: LocalSubscriber, header: MediaFrameHeader): boolean {
    const first = sub.firstFrame;
    return (
      first !== null &&
      header.stream === first.stream &&
      header.stream === sub.channel.handle?.stream &&
      compareEpochSeq(header, first) >= 0
    );
  }

  #setPhase(ch: SharedStreamChannel, phase: MediaViewPhase, reason?: string): void {
    // Once the Host has spoken again after a failure, or said the picture is withheld, the 6 s
    // watchdog's verdict no longer stands.
    const spoke = phase === "protected" || (ch.phase === "failed" && phase !== "failed");
    ch.phase = phase;
    ch.reason = phase === "failed" || phase === "protected" ? reason : undefined;
    for (const sub of ch.subscribers) {
      if (phase === "protected") {
        sub.firstFrame = null;
        sub.stale = true;
      }
      if (spoke) sub.noPicture = false;
      this.#syncWatchdog(sub);
      this.#publish(sub);
    }
  }

  #viewState(sub: LocalSubscriber): MediaViewState {
    const { channel } = sub;
    if (channel.phase === "failed") {
      return { phase: "failed", reason: channel.reason ?? "failed", stale: sub.stale };
    }
    if (channel.phase === "protected") {
      return { phase: "protected", reason: channel.reason ?? "protected", stale: sub.stale };
    }
    if (sub.noPicture) return { phase: "failed", reason: "no-picture", stale: sub.stale };
    return { phase: channel.phase, stale: sub.stale };
  }

  #publish(sub: LocalSubscriber): void {
    if (sub.closed) return;
    const next = this.#viewState(sub);
    const last = sub.emitted;
    if (
      last &&
      last.phase === next.phase &&
      last.reason === next.reason &&
      last.stale === next.stale
    ) {
      return;
    }
    sub.emitted = next;
    sub.callbacks.onState?.(next);
  }

  /**
   * Runs the first-picture watchdog only while a view is stale and the Host has neither said it
   * failed nor that it withholds the picture.
   */
  #syncWatchdog(sub: LocalSubscriber): void {
    const wanted =
      !sub.closed &&
      !this.#disposed &&
      !this.#paused &&
      sub.stale &&
      sub.channel.phase !== "failed" &&
      sub.channel.phase !== "protected";
    if (!wanted) {
      this.#disarmWatchdog(sub);
      return;
    }
    const watchdog = (sub.watchdog ??= { keyframe: null, fail: null });
    if (!sub.noPicture && watchdog.fail === null) {
      watchdog.fail = setTimeout(() => {
        watchdog.fail = null;
        sub.noPicture = true;
        this.#publish(sub);
      }, noPictureAfterMs);
    }
    // Arm a keyframe request for each OPEN and keep the view's original picture deadline.
    const handle = sub.channel.handle;
    if (handle && watchdog.keyframe === null) {
      watchdog.keyframe = setTimeout(() => this.#sendKeyRequest(handle), keyframeAfterMs);
    }
  }

  #disarmWatchdog(sub: LocalSubscriber): void {
    if (!sub.watchdog) return;
    if (sub.watchdog.keyframe !== null) clearTimeout(sub.watchdog.keyframe);
    if (sub.watchdog.fail !== null) clearTimeout(sub.watchdog.fail);
    sub.watchdog = null;
  }

  #sendKeyRequest(handle: StreamHandle): void {
    if (!this.#canSend()) return;
    this.#transport!.send(encodeKeyReqRecord(handle.stream, handle.config?.epoch ?? 0));
  }

  #effectiveMode(ch: SharedStreamChannel): "control" | "watch" {
    for (const s of ch.subscribers) {
      if (s.mode === "control") return "control";
    }
    return "watch";
  }

  #effectiveViewLongSide(subs: readonly LocalSubscriber[]): number {
    const controls = subs.filter((s) => s.mode === "control");
    const drivers = controls.length > 0 ? controls : subs;
    return Math.max(...drivers.map((s) => s.viewLongSide));
  }

  #syncRate(ch: SharedStreamChannel): void {
    if (ch.handle) this.#syncHandleRate(ch.handle);
  }

  /** One RATE per handle, for the largest picture any of its consumers' views shows. */
  #syncHandleRate(handle: StreamHandle): void {
    const subs = [...handle.channels].flatMap((ch) => [...ch.subscribers]);
    if (subs.length === 0) return;
    const next = this.#effectiveViewLongSide(subs);
    if (next === handle.sentViewLongSide) return;
    handle.sentViewLongSide = next;
    if (this.#canSend()) {
      this.#transport!.send(
        encodeRateRecord({
          stream: handle.stream,
          maxBitrateBps: 0,
          maxFps: 0,
          maxLongSide: next,
        }),
      );
    }
  }

  #acknowledge(sub: LocalSubscriber, header: MediaFrameHeader): void {
    // Frames already in flight on the handle still owe credit after the picture is withheld.
    const handle = sub.channel.handle;
    if (!handle || sub.closed || handle.stream !== header.stream) return;
    if (sub.lastAck && compareEpochSeq(header, sub.lastAck) <= 0) return;
    sub.lastAck = header;
    this.#flushAck(handle);
  }

  /** ACK through the last frame every consumer has taken or dropped. */
  #flushAck(handle: StreamHandle): void {
    if (!this.#canSend() || !handle.lastFrame) return;
    let minAck: { epoch: number; sequence: number } = handle.lastFrame;
    for (const ch of handle.channels) {
      for (const s of ch.subscribers) {
        if (!s.callbacks.onFrame) continue;
        if (!s.lastAck) return;
        if (compareEpochSeq(s.lastAck, minAck) < 0) minAck = s.lastAck;
      }
    }
    if (handle.acknowledged && compareEpochSeq(minAck, handle.acknowledged) <= 0) return;
    handle.acknowledged = minAck;
    this.#transport!.send(encodeAckRecord(handle.stream, minAck.epoch, minAck.sequence));
  }

  /**
   * Subscribes the channel again under a new request id (a mode change, or Retry). A request the
   * Home still holds is ended first, so no alias outlives the channel's current one.
   */
  #resubscribeInPlace(ch: SharedStreamChannel): void {
    this.#clearResubscribeTimer(ch);
    if (ch.subscribedOnTransport !== null && ch.subscribedOnTransport === this.#transport) {
      this.#sendUnsubscribe(ch);
    }
    this.#channelsByRequest.delete(ch.requestId);
    ch.requestId = `req_${this.#nextId++}`;
    this.#channelsByRequest.set(ch.requestId, ch);
    this.#sendSubscribe(ch);
  }

  #sendUnsubscribe(ch: SharedStreamChannel): void {
    if (!this.#canSend()) return;
    const stream = ch.handle?.stream;
    this.#transport!.send(
      encodeControlRecord({
        type: MediaRecordType.UNSUBSCRIBE,
        stream: stream ?? 0,
        body: { ...(stream !== undefined ? { stream } : {}), requestId: ch.requestId },
      }),
    );
  }

  #sendSubscribe(ch: SharedStreamChannel): void {
    if (!this.#transport || this.#transport.readyState !== "open") return;
    ch.subscribedOnTransport = this.#transport;
    const mode = this.#effectiveMode(ch);
    ch.subscribedMode = mode;
    const viewLongSide = this.#effectiveViewLongSide([...ch.subscribers]);
    ch.subscribedViewLongSide = viewLongSide;
    this.#transport.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: ch.requestId,
          target: ch.target,
          mode,
          maxLongSide: this.#maxLongSide,
          viewLongSide,
        },
      }),
    );
  }

  #scheduleResubscribe(ch: SharedStreamChannel): void {
    if (ch.resubscribeTimer !== null || ch.closed || this.#disposed || this.#paused) return;
    const delay = Math.min(
      reconnectMaxMs,
      reconnectBaseMs * 2 ** Math.min(ch.resubscribeAttempts, 4),
    );
    ch.resubscribeAttempts += 1;
    ch.resubscribeTimer = setTimeout(() => {
      ch.resubscribeTimer = null;
      if (ch.closed || this.#disposed || this.#paused || this.#updateRequired) return;
      if (this.#transport?.readyState === "open") {
        this.#resubscribeInPlace(ch);
      } else {
        this.#ensureConnected();
      }
    }, delay);
  }

  #clearResubscribeTimer(ch: SharedStreamChannel): void {
    if (ch.resubscribeTimer !== null) {
      clearTimeout(ch.resubscribeTimer);
      ch.resubscribeTimer = null;
    }
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }

  #scheduleIdleDisconnect(): void {
    if (
      (this.#idleDisconnectMs <= 0 && !this.#preconnects.size) ||
      this.#disposed ||
      this.#paused ||
      this.#updateRequired ||
      !this.#transport
    ) {
      this.#disconnectIdle();
      return;
    }
    this.#clearIdleTimer();
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (!this.#channelsByKey.size && !this.#preconnects.size) this.#disconnectIdle();
    }, this.#idleDisconnectMs);
  }

  #disconnectIdle(): void {
    this.#clearIdleTimer();
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#transport?.close(1000, "No active media subscriptions");
    this.#transport = null;
    this.#handles.clear();
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer !== null || this.#disposed || this.#updateRequired) return;
    const delay = Math.min(
      reconnectMaxMs,
      reconnectBaseMs * 2 ** Math.min(this.#reconnectAttempts, 4),
    );
    this.#reconnectAttempts += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      if (!this.#disposed && !this.#paused && this.#channelsByKey.size > 0) {
        this.#ensureConnected();
      }
    }, delay);
  }
}
