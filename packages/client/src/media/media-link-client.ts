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
 * - Client-side stream fan-out: multiple local views of the same
 *   `(sessionId, surfaceId)` (e.g. a viewfinder thumbnail + main viewport)
 *   share ONE Host subscription so detaching one never orphans the other.
 * - Each local view gets one state: `connecting | live | failed(reason)` and
 *   whether it is stale. A view is stale until a frame received on the current
 *   Host subscription has been decoded by that view; CONFIG, STATE and posters
 *   never count, whatever order they arrive in.
 * - Before its first decoded frame a view asks for a keyframe at 1 s and fails
 *   with `no-picture` at 6 s if the Host has said nothing. After it, no watchdog.
 * - Resubscribes with bounded backoff on a `CLOSE` the Host marks `tryAgain`. A view
 *   joining a failed subscription subscribes it again: remounting a view is its Retry.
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
  type MediaStreamLifecycleState,
} from "@opensteer/media";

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

export type MediaViewPhase = "connecting" | "live" | "failed";

/** Everything a view needs to say about its subscription. */
export interface MediaViewState {
  readonly phase: MediaViewPhase;
  /** Why it failed: `no-picture`, `asleep`, `update-required`, or the Host's CLOSE reason. */
  readonly reason?: string;
  /** No frame received on this subscription has been decoded yet. */
  readonly stale: boolean;
}

export interface MediaSubscriptionCallbacks {
  onState?(state: MediaViewState): void;
  onConfig?(config: MediaConfigBody): void;
  onFrame?(header: MediaFrameHeader, payload: Uint8Array): void;
  onPoster?(header: MediaPosterHeader, payload: Uint8Array): void;
}

export interface MediaSubscriptionRequest {
  readonly sessionId: string;
  readonly surfaceId: string;
  readonly mode: "control" | "watch";
  /** The long side the view shows now, in device pixels. */
  readonly viewLongSide: number;
  readonly callbacks: MediaSubscriptionCallbacks;
}

export interface MediaSubscriptionHandle {
  readonly requestId: string;
  readonly stream: number | null;
  /** Call at decoder output for a frame `onFrame` delivered: acknowledges it and ends staleness. */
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
  /** The first frame handed to this view on the channel's current Host subscription. */
  firstFrame: FramePosition | null;
  stale: boolean;
  /** The 6 s watchdog fired without the Host saying anything. */
  noPicture: boolean;
  watchdog: {
    readonly keyframe: ReturnType<typeof setTimeout>;
    readonly fail: ReturnType<typeof setTimeout>;
  } | null;
  emitted: MediaViewState | null;
  closed: boolean;
}

interface SharedStreamChannel {
  readonly targetKey: string;
  readonly sessionId: string;
  readonly surfaceId: string;
  readonly subscribers: Set<LocalSubscriber>;
  requestId: string;
  stream: number | null;
  phase: MediaViewPhase;
  reason: string | undefined;
  lastConfig: MediaConfigBody | null;
  lastPoster: { readonly header: MediaPosterHeader; readonly payload: Uint8Array } | null;
  lastSentViewLongSide: number | undefined;
  subscribedMode: "control" | "watch" | null;
  resubscribeTimer: ReturnType<typeof setTimeout> | null;
  resubscribeAttempts: number;
  subscribedOnTransport: BinaryMediaTransport | null;
  closed: boolean;
}

const reconnectBaseMs = 250;
const reconnectMaxMs = 4_000;
const keyframeAfterMs = 1_000;
const noPictureAfterMs = 6_000;
const updateRequiredCloseCode = 4010;
const updateRequiredReason = "update-required";

function targetKeyOf(sessionId: string, surfaceId: string): string {
  return `${sessionId}:${surfaceId}`;
}

function compareEpochSeq(
  a: { epoch: number; sequence: number },
  b: { epoch: number; sequence: number },
): number {
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;
  return a.sequence - b.sequence;
}

function hostPhase(state: MediaStreamLifecycleState): MediaViewPhase {
  return state === "starting" ? "connecting" : state === "live" ? "live" : "failed";
}

export class MediaLinkClient {
  readonly #connect: BinaryMediaTransportFactory;
  readonly #maxLongSide: number;
  readonly #autoReconnect: boolean;
  readonly #channelsByTarget = new Map<string, SharedStreamChannel>();
  readonly #channelsByRequest = new Map<string, SharedStreamChannel>();
  readonly #channelsByStream = new Map<number, SharedStreamChannel>();

  #transport: BinaryMediaTransport | null = null;
  #nextId = 1;
  #reconnectAttempts = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #paused = false;
  #disposed = false;
  #updateRequired = false;

  constructor(connect: BinaryMediaTransportFactory, options: MediaLinkClientOptions) {
    this.#connect = connect;
    this.#maxLongSide = Math.round(options.maxLongSide);
    this.#autoReconnect = options.autoReconnect ?? true;
  }

  get subscriptionCount(): number {
    let total = 0;
    for (const ch of this.#channelsByTarget.values()) {
      total += ch.subscribers.size;
    }
    return total;
  }

  subscribe(request: MediaSubscriptionRequest): MediaSubscriptionHandle {
    if (this.#disposed) {
      throw new Error("MediaLinkClient is disposed.");
    }
    const targetKey = targetKeyOf(request.sessionId, request.surfaceId);
    let channel = this.#channelsByTarget.get(targetKey);
    const createdChannel = !channel;

    if (!channel) {
      const requestId = `req_${this.#nextId++}`;
      channel = {
        targetKey,
        sessionId: request.sessionId,
        surfaceId: request.surfaceId,
        subscribers: new Set(),
        requestId,
        stream: null,
        phase: this.#updateRequired ? "failed" : "connecting",
        reason: this.#updateRequired ? updateRequiredReason : undefined,
        lastConfig: null,
        lastPoster: null,
        lastSentViewLongSide: undefined,
        subscribedMode: null,
        resubscribeTimer: null,
        resubscribeAttempts: 0,
        subscribedOnTransport: null,
        closed: false,
      };
      this.#channelsByTarget.set(targetKey, channel);
      this.#channelsByRequest.set(requestId, channel);
    }

    const local: LocalSubscriber = {
      id: `sub_${this.#nextId++}`,
      channel,
      mode: request.mode,
      callbacks: request.callbacks,
      viewLongSide: Math.round(request.viewLongSide),
      lastAck: null,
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
      if (channel.lastConfig) local.callbacks.onConfig?.(channel.lastConfig);
      if (channel.lastPoster) {
        local.callbacks.onPoster?.(channel.lastPoster.header, channel.lastPoster.payload);
      }
      const modeChanged =
        channel.subscribedMode !== null && this.#effectiveMode(channel) !== channel.subscribedMode;
      if (channel.phase === "failed" && !this.#updateRequired) {
        this.#retry(channel);
      } else if (modeChanged && this.#canSend()) {
        this.#resubscribeInPlace(channel);
      } else {
        this.#syncChannelRate(channel);
        // The joining view has no reference picture: one keyframe paints it.
        if (channel.stream !== null && channel.phase === "live" && this.#canSend()) {
          this.#transport!.send(encodeKeyReqRecord(channel.stream, channel.lastConfig?.epoch ?? 0));
        }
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
        return channel.stream;
      },
      decoded: (header) => {
        if (local.closed || !this.#onCurrentSubscription(local, header)) return;
        if (local.stale) {
          local.stale = false;
          local.noPicture = false;
          this.#syncWatchdog(local);
          this.#publish(local);
        }
        local.lastAck = { epoch: header.epoch, sequence: header.sequence };
        this.#flushChannelAck(channel);
      },
      requestKeyframe: () => {
        if (local.closed || channel.stream === null || !this.#canSend()) return;
        this.#transport!.send(encodeKeyReqRecord(channel.stream, channel.lastConfig?.epoch ?? 0));
      },
      setViewLongSide: (longSide) => {
        if (local.closed || longSide <= 0) return;
        local.viewLongSide = Math.round(longSide);
        this.#syncChannelRate(channel);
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
            this.#syncChannelRate(channel);
            // Release any acknowledgement the departed view was holding back.
            this.#flushChannelAck(channel);
          }
          return;
        }

        // Last local subscriber detached: tear down the Host subscription cleanly.
        channel.closed = true;
        this.#clearResubscribeTimer(channel);
        this.#channelsByTarget.delete(channel.targetKey);
        this.#channelsByRequest.delete(channel.requestId);
        if (channel.stream !== null) this.#channelsByStream.delete(channel.stream);
        if (this.#transport?.readyState === "open") {
          this.#transport.send(
            encodeControlRecord({
              type: MediaRecordType.UNSUBSCRIBE,
              stream: channel.stream ?? 0,
              body: {
                ...(channel.stream !== null ? { stream: channel.stream } : {}),
                requestId: channel.requestId,
              },
            }),
          );
        }
        if (this.#channelsByTarget.size === 0) {
          this.#disconnectIdle();
        }
      },
    };
  }

  /** Suspends all streams (e.g. app backgrounded past grace): every Host subscription ends. */
  pause(): void {
    if (this.#disposed || this.#paused) return;
    this.#paused = true;
    for (const ch of this.#channelsByTarget.values()) {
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
    if (this.#updateRequired || this.#channelsByTarget.size === 0) return;
    for (const ch of this.#channelsByTarget.values()) {
      for (const sub of ch.subscribers) this.#syncWatchdog(sub);
    }
    this.#reconnectAttempts = 0;
    this.#ensureConnected();
  }

  /** Forces an immediate reconnect (e.g. after network change or tab wake). */
  reconnect(): void {
    if (this.#disposed || this.#updateRequired || this.#paused || this.#channelsByTarget.size === 0)
      return;
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#reconnectAttempts = 0;
    this.#transport?.close(1000, "Reconnect requested");
    this.#transport = null;
    this.#channelsByStream.clear();
    for (const ch of this.#channelsByTarget.values()) {
      this.#clearResubscribeTimer(ch);
      this.#endHostSubscription(ch);
      this.#setPhase(ch, "connecting");
    }
    this.#ensureConnected();
  }

  /** Reconnects immediately if currently disconnected (no-op if already open). */
  nudgeReconnect(): void {
    if (
      this.#disposed ||
      this.#updateRequired ||
      this.#paused ||
      this.#channelsByTarget.size === 0 ||
      this.#transport?.readyState === "open"
    ) {
      return;
    }
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#reconnectAttempts = 0;
    if (this.#transport === null) {
      this.#ensureConnected();
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#transport?.close(1000, "Client disposed");
    this.#transport = null;
    for (const ch of this.#channelsByTarget.values()) {
      ch.closed = true;
      this.#clearResubscribeTimer(ch);
      for (const s of ch.subscribers) {
        s.closed = true;
        this.#disarmWatchdog(s);
      }
      ch.subscribers.clear();
    }
    this.#channelsByTarget.clear();
    this.#channelsByRequest.clear();
    this.#channelsByStream.clear();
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
        for (const ch of this.#channelsByTarget.values()) {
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
        this.#transport = null;
        this.#channelsByStream.clear();
        if (code === updateRequiredCloseCode) {
          this.#requireUpdate();
          return;
        }
        for (const ch of this.#channelsByTarget.values()) {
          this.#clearResubscribeTimer(ch);
          this.#endHostSubscription(ch);
          this.#setPhase(ch, "connecting");
        }
        if (
          !this.#disposed &&
          !this.#paused &&
          this.#channelsByTarget.size > 0 &&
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
    for (const ch of this.#channelsByTarget.values()) {
      this.#clearResubscribeTimer(ch);
      this.#endHostSubscription(ch);
      this.#setPhase(ch, "failed", updateRequiredReason);
    }
  }

  #onMessage(raw: Uint8Array): void {
    let peek: ReturnType<typeof peekMediaRecord>;
    try {
      peek = peekMediaRecord(raw);
    } catch (error) {
      if (error instanceof MediaWireVersionError) {
        this.#transport?.close(updateRequiredCloseCode, "Unsupported media wire version");
        this.#transport = null;
        this.#channelsByStream.clear();
        this.#requireUpdate();
      }
      return;
    }

    // Fast path: FRAME (zero JSON, zero payload copy)
    if (peek.type === MediaRecordType.FRAME) {
      const ch = this.#channelsByStream.get(peek.stream);
      if (!ch || ch.closed) return;
      const header = readFrameHeader(raw);
      const payload = raw.subarray(40);
      for (const sub of ch.subscribers) {
        if (sub.closed) continue;
        sub.firstFrame ??= {
          stream: header.stream,
          epoch: header.epoch,
          sequence: header.sequence,
        };
        sub.callbacks.onFrame?.(header, payload);
      }
      return;
    }

    if (peek.type === MediaRecordType.POSTER) {
      const ch = this.#channelsByStream.get(peek.stream);
      if (!ch || ch.closed) return;
      const poster = readPosterRecord(raw);
      const posterCopy = poster.payload.slice();
      ch.lastPoster = { header: poster.header, payload: posterCopy };
      for (const sub of ch.subscribers) {
        if (!sub.closed) sub.callbacks.onPoster?.(poster.header, posterCopy);
      }
      return;
    }

    const record = decodeMediaRecord(raw);
    switch (record.type) {
      case MediaRecordType.OPEN: {
        const ch = record.body.requestId
          ? this.#channelsByRequest.get(record.body.requestId)
          : this.#channelsByStream.get(record.stream);
        if (!ch || ch.closed) return;
        if (ch.stream !== null && ch.stream !== record.stream) {
          this.#channelsByStream.delete(ch.stream);
        }
        // Everything after OPEN belongs to this Host subscription; nothing before it counts.
        this.#markStale(ch);
        ch.stream = record.stream;
        ch.resubscribeAttempts = 0;
        this.#channelsByStream.set(record.stream, ch);
        return;
      }
      case MediaRecordType.CONFIG: {
        const ch = this.#channelsByStream.get(record.stream);
        if (!ch || ch.closed) return;
        ch.lastConfig = record.body;
        for (const sub of ch.subscribers) {
          if (!sub.closed) sub.callbacks.onConfig?.(record.body);
        }
        return;
      }
      case MediaRecordType.STATE: {
        const ch = this.#channelsByStream.get(record.stream);
        if (!ch || ch.closed) return;
        const phase = hostPhase(record.body.state);
        this.#setPhase(
          ch,
          phase,
          phase === "failed" ? (record.body.reason ?? record.body.state) : undefined,
        );
        return;
      }
      case MediaRecordType.CLOSE: {
        const ch =
          record.stream > 0
            ? this.#channelsByStream.get(record.stream)
            : record.body.requestId
              ? this.#channelsByRequest.get(record.body.requestId)
              : undefined;
        if (!ch || ch.closed) return;
        this.#endHostSubscription(ch);
        ch.lastConfig = null;
        if (record.body.tryAgain === true && !this.#paused && !this.#disposed) {
          this.#setPhase(ch, "connecting");
          this.#scheduleResubscribe(ch);
        } else {
          this.#setPhase(ch, "failed", record.body.reason ?? "closed");
        }
        return;
      }
      default:
        return;
    }
  }

  /** The channel's Host subscription ended: it subscribes again before it shows anything new. */
  #endHostSubscription(ch: SharedStreamChannel): void {
    if (ch.stream !== null && this.#channelsByStream.get(ch.stream) === ch) {
      this.#channelsByStream.delete(ch.stream);
    }
    ch.stream = null;
    ch.subscribedMode = null;
    ch.subscribedOnTransport = null;
    this.#markStale(ch);
  }

  /** A Host subscription began or ended: every view is stale until it decodes one of its frames. */
  #markStale(ch: SharedStreamChannel): void {
    for (const sub of ch.subscribers) {
      sub.firstFrame = null;
      sub.lastAck = null;
      if (!sub.stale) {
        sub.stale = true;
        this.#syncWatchdog(sub);
        this.#publish(sub);
      }
    }
  }

  /** Whether `header` was received on the view's current Host subscription. */
  #onCurrentSubscription(sub: LocalSubscriber, header: MediaFrameHeader): boolean {
    const first = sub.firstFrame;
    return (
      first !== null &&
      header.stream === first.stream &&
      header.stream === sub.channel.stream &&
      compareEpochSeq(header, first) >= 0
    );
  }

  #setPhase(ch: SharedStreamChannel, phase: MediaViewPhase, reason?: string): void {
    const recovered = ch.phase === "failed" && phase !== "failed";
    ch.phase = phase;
    ch.reason = phase === "failed" ? reason : undefined;
    for (const sub of ch.subscribers) {
      // Once the Host has spoken again after a failure, the 6 s watchdog starts afresh.
      if (recovered) sub.noPicture = false;
      this.#syncWatchdog(sub);
      this.#publish(sub);
    }
  }

  #viewState(sub: LocalSubscriber): MediaViewState {
    const { channel } = sub;
    if (channel.phase === "failed") {
      return { phase: "failed", reason: channel.reason ?? "failed", stale: sub.stale };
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

  /** Runs the first-picture watchdog only while a view is stale and the Host has not said it failed. */
  #syncWatchdog(sub: LocalSubscriber): void {
    const wanted =
      !sub.closed &&
      !this.#disposed &&
      !this.#paused &&
      sub.stale &&
      !sub.noPicture &&
      sub.channel.phase !== "failed";
    if (!wanted) {
      this.#disarmWatchdog(sub);
      return;
    }
    if (sub.watchdog) return;
    sub.watchdog = {
      keyframe: setTimeout(() => {
        const ch = sub.channel;
        if (ch.stream !== null && this.#canSend()) {
          this.#transport!.send(encodeKeyReqRecord(ch.stream, ch.lastConfig?.epoch ?? 0));
        }
      }, keyframeAfterMs),
      fail: setTimeout(() => {
        sub.watchdog = null;
        sub.noPicture = true;
        this.#publish(sub);
      }, noPictureAfterMs),
    };
  }

  #disarmWatchdog(sub: LocalSubscriber): void {
    if (!sub.watchdog) return;
    clearTimeout(sub.watchdog.keyframe);
    clearTimeout(sub.watchdog.fail);
    sub.watchdog = null;
  }

  #effectiveMode(ch: SharedStreamChannel): "control" | "watch" {
    for (const s of ch.subscribers) {
      if (s.mode === "control") return "control";
    }
    return "watch";
  }

  #effectiveViewLongSide(ch: SharedStreamChannel): number {
    const subs = [...ch.subscribers];
    const controls = subs.filter((s) => s.mode === "control");
    const drivers = controls.length > 0 ? controls : subs;
    return Math.max(...drivers.map((s) => s.viewLongSide));
  }

  #syncChannelRate(ch: SharedStreamChannel): void {
    const next = this.#effectiveViewLongSide(ch);
    if (next === ch.lastSentViewLongSide) return;
    ch.lastSentViewLongSide = next;
    if (ch.stream !== null && this.#canSend()) {
      this.#transport!.send(
        encodeRateRecord({ stream: ch.stream, maxBitrateBps: 0, maxFps: 0, maxLongSide: next }),
      );
    }
  }

  /** ACKs the oldest picture any view has decoded, so a fast thumbnail never outruns the viewport. */
  #flushChannelAck(ch: SharedStreamChannel): void {
    if (ch.stream === null || !this.#canSend()) return;
    let minAck: { epoch: number; sequence: number } | null = null;
    for (const s of ch.subscribers) {
      if (s.lastAck && (!minAck || compareEpochSeq(s.lastAck, minAck) < 0)) minAck = s.lastAck;
    }
    if (minAck) this.#transport!.send(encodeAckRecord(ch.stream, minAck.epoch, minAck.sequence));
  }

  #resubscribeInPlace(ch: SharedStreamChannel): void {
    this.#clearResubscribeTimer(ch);
    this.#channelsByRequest.delete(ch.requestId);
    ch.requestId = `req_${this.#nextId++}`;
    this.#channelsByRequest.set(ch.requestId, ch);
    this.#sendSubscribe(ch);
  }

  #sendSubscribe(ch: SharedStreamChannel): void {
    if (!this.#transport || this.#transport.readyState !== "open") return;
    ch.subscribedOnTransport = this.#transport;
    const mode = this.#effectiveMode(ch);
    ch.subscribedMode = mode;
    const viewLongSide = this.#effectiveViewLongSide(ch);
    ch.lastSentViewLongSide = viewLongSide;
    this.#transport.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: ch.requestId,
          target: { kind: "browser", sessionId: ch.sessionId, surfaceId: ch.surfaceId },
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

  #disconnectIdle(): void {
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#transport?.close(1000, "No active media subscriptions");
    this.#transport = null;
    this.#channelsByStream.clear();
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
      if (!this.#disposed && !this.#paused && this.#channelsByTarget.size > 0) {
        this.#ensureConnected();
      }
    }, delay);
  }
}
