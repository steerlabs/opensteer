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
 * - Client-side stream fan-out: multiple local components subscribing to the
 *   same `(sessionId, surfaceId)` (e.g. a viewfinder thumbnail + main viewport)
 *   share ONE Host subscription so detaching one never orphans or cancels the other.
 * - Scopes `have = { epoch, sequence, instanceId }` to the exact Host stream
 *   instance and clears it on `CLOSE`, instance change, or decoder reset.
 * - Automatically resubscribes (without `have`, bounded backoff) on non-terminal
 *   `CLOSE` (`tryAgain`, `slow-viewer`, `producer-lost`, `first-frame-timeout`).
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
  type MediaSubscribeHave,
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

export type MediaSubscriptionStatus =
  "connecting" | "starting" | "live" | "asleep" | "paused" | "unavailable" | "update-required";

export interface MediaSubscriptionCallbacks {
  onStatus?(status: MediaSubscriptionStatus, reason?: string): void;
  /** Fired when the Host confirms a delta-resume `SUBSCRIBE.have` is already caught up at `epoch`. */
  onCaughtUp?(epoch: number): void;
  onConfig?(config: MediaConfigBody): void;
  onReplayThrough?(replay: { readonly epoch: number; readonly sequence: number }): void;
  onFrame?(header: MediaFrameHeader, payload: Uint8Array): void;
  onPoster?(header: MediaPosterHeader, payload: Uint8Array): void;
  /** Fired whenever the Host stream closes or opens a new `instanceId` (invalidating prior epoch/sequence cursors). */
  onStreamReset?(): void;
}

export interface MediaSubscriptionRequest {
  readonly sessionId: string;
  readonly surfaceId: string;
  readonly mode: "control" | "watch";
  readonly maxLongSide?: number;
  readonly callbacks: MediaSubscriptionCallbacks;
}

export interface MediaSubscriptionHandle {
  readonly requestId: string;
  readonly stream: number | null;
  sendAck(epoch: number, sequence: number): void;
  requestKeyframe(epoch: number): void;
  setMaxLongSide(maxLongSide: number): void;
  /** Clears the cached delta-resume cursor (call whenever the local decoder resets). */
  clearHave(): void;
  unsubscribe(): void;
}

interface LocalSubscriber {
  readonly id: string;
  readonly channel: SharedStreamChannel;
  readonly mode: "control" | "watch";
  readonly callbacks: MediaSubscriptionCallbacks;
  maxLongSide: number | undefined;
  lastAck: { readonly epoch: number; readonly sequence: number } | null;
  closed: boolean;
}

interface SharedStreamChannel {
  readonly targetKey: string;
  readonly sessionId: string;
  readonly surfaceId: string;
  readonly subscribers: Set<LocalSubscriber>;
  requestId: string;
  stream: number | null;
  instanceId: string | undefined;
  have: MediaSubscribeHave | undefined;
  status: MediaSubscriptionStatus;
  reason: string | undefined;
  lastConfig: MediaConfigBody | null;
  lastPoster: { readonly header: MediaPosterHeader; readonly payload: Uint8Array } | null;
  lastSentMaxLongSide: number | undefined;
  subscribedMode: "control" | "watch" | null;
  resubscribeTimer: ReturnType<typeof setTimeout> | null;
  resubscribeAttempts: number;
  subscribedOnTransport: BinaryMediaTransport | null;
  closed: boolean;
}

const reconnectBaseMs = 250;
const reconnectMaxMs = 4_000;
const updateRequiredCloseCode = 4010;
const retryableCloseCode = 1013;
const retryableCloseReasons = new Set([
  "slow-viewer",
  "producer-lost",
  "uplink-closed",
  "first-frame-timeout",
  "producer-start-failed",
  "invalid-media-record",
]);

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

export class MediaLinkClient {
  readonly #connect: BinaryMediaTransportFactory;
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

  constructor(
    connect: BinaryMediaTransportFactory,
    options: { readonly autoReconnect?: boolean } = {},
  ) {
    this.#connect = connect;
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
    const localId = `sub_${this.#nextId++}`;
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
        instanceId: undefined,
        have: undefined,
        status: this.#updateRequired ? "update-required" : this.#paused ? "paused" : "connecting",
        reason: undefined,
        lastConfig: null,
        lastPoster: null,
        lastSentMaxLongSide: undefined,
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
      id: localId,
      channel,
      mode: request.mode,
      callbacks: request.callbacks,
      maxLongSide: request.maxLongSide,
      lastAck: null,
      closed: false,
    };
    channel.subscribers.add(local);

    // Emit current channel state immediately to the newly attached local subscriber.
    local.callbacks.onStatus?.(channel.status, channel.reason);
    if (!createdChannel) {
      if (channel.lastConfig) local.callbacks.onConfig?.(channel.lastConfig);
      if (channel.lastPoster) {
        local.callbacks.onPoster?.(channel.lastPoster.header, channel.lastPoster.payload);
      }
      const nextMode = this.#effectiveMode(channel);
      const modeChanged = channel.subscribedMode !== null && nextMode !== channel.subscribedMode;
      const needsReplayForJoiner = channel.stream === null && channel.have !== undefined;
      if (
        (modeChanged || needsReplayForJoiner) &&
        !this.#updateRequired &&
        !this.#paused &&
        this.#transport?.readyState === "open"
      ) {
        this.#resubscribeInPlace(channel, false);
      } else {
        if (channel.stream === null) {
          // A fresh listener joined while connecting/reconnecting: clear `have` so the
          // upcoming SUBSCRIBE replays CONFIG + keyframe/GOP instead of resuming caught-up.
          channel.have = undefined;
        }
        this.#syncChannelRate(channel);
        // If a second canvas joins an already-live stream, request an IDR so it paints immediately.
        if (
          channel.stream !== null &&
          channel.status === "live" &&
          this.#transport?.readyState === "open"
        ) {
          this.#transport.send(encodeKeyReqRecord(channel.stream, channel.lastConfig?.epoch ?? 0));
        }
      }
    } else if (!this.#updateRequired && !this.#paused) {
      this.#ensureConnected();
      if (this.#transport?.readyState === "open") {
        this.#sendSubscribe(channel);
      }
    }

    return {
      requestId: localId,
      get stream() {
        return channel.stream;
      },
      sendAck: (epoch, sequence) => {
        if (local.closed || channel.stream === null || this.#transport?.readyState !== "open")
          return;
        local.lastAck = { epoch, sequence };
        this.#flushChannelAck(channel, epoch, sequence);
      },
      requestKeyframe: (epoch) => {
        if (local.closed || channel.stream === null || this.#transport?.readyState !== "open")
          return;
        this.#transport.send(encodeKeyReqRecord(channel.stream, epoch));
      },
      setMaxLongSide: (maxLongSide) => {
        if (local.closed || maxLongSide <= 0) return;
        local.maxLongSide = Math.round(maxLongSide);
        this.#syncChannelRate(channel);
      },
      clearHave: () => {
        channel.have = undefined;
      },
      unsubscribe: () => {
        if (local.closed) return;
        local.closed = true;
        channel.subscribers.delete(local);
        if (channel.subscribers.size > 0) {
          const nextMode = this.#effectiveMode(channel);
          const modeChanged =
            channel.subscribedMode !== null && nextMode !== channel.subscribedMode;
          if (
            modeChanged &&
            !this.#updateRequired &&
            !this.#paused &&
            this.#transport?.readyState === "open"
          ) {
            this.#resubscribeInPlace(channel, true);
          } else {
            this.#syncChannelRate(channel);
          }
          // Flush any pending ACK held back by the departed subscriber.
          let latest: { epoch: number; sequence: number } | null = null;
          for (const remaining of channel.subscribers) {
            if (remaining.lastAck && (!latest || compareEpochSeq(remaining.lastAck, latest) < 0)) {
              latest = remaining.lastAck;
            }
          }
          if (latest && channel.stream !== null && this.#transport?.readyState === "open") {
            this.#transport.send(encodeAckRecord(channel.stream, latest.epoch, latest.sequence));
          }
          return;
        }

        // Last local subscriber detached: tear down the Host subscription cleanly.
        channel.closed = true;
        this.#clearResubscribeTimer(channel);
        this.#channelsByTarget.delete(channel.targetKey);
        this.#channelsByRequest.delete(channel.requestId);
        if (channel.stream !== null) {
          this.#channelsByStream.delete(channel.stream);
          if (this.#transport?.readyState === "open") {
            this.#transport.send(
              encodeControlRecord({
                type: MediaRecordType.UNSUBSCRIBE,
                stream: channel.stream,
                body: { stream: channel.stream, requestId: channel.requestId },
              }),
            );
          }
        } else if (this.#transport?.readyState === "open") {
          this.#transport.send(
            encodeControlRecord({
              type: MediaRecordType.UNSUBSCRIBE,
              stream: 0,
              body: { requestId: channel.requestId },
            }),
          );
        }
        if (this.#channelsByTarget.size === 0) {
          this.#disconnectIdle();
        }
      },
    };
  }

  /** Suspends all active streams (e.g. app backgrounded past grace), preserving `have` cursors. */
  pause(): void {
    if (this.#disposed || this.#paused) return;
    this.#paused = true;
    for (const ch of this.#channelsByTarget.values()) {
      this.#clearResubscribeTimer(ch);
      ch.stream = null;
      ch.subscribedMode = null;
      ch.subscribedOnTransport = null;
      if (ch.status !== "asleep" && ch.status !== "update-required") {
        this.#setStatus(ch, "paused");
      }
    }
    this.#disconnectIdle();
  }

  /** Resumes suspended streams immediately. */
  resume(): void {
    if (this.#disposed || !this.#paused) return;
    this.#paused = false;
    if (this.#updateRequired || this.#channelsByTarget.size === 0) return;
    for (const ch of this.#channelsByTarget.values()) {
      if (ch.status === "paused") {
        this.#setStatus(ch, "connecting");
      }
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
      ch.stream = null;
      ch.subscribedMode = null;
      ch.subscribedOnTransport = null;
      if (ch.status !== "asleep") {
        this.#setStatus(ch, "connecting");
      }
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
      for (const s of ch.subscribers) s.closed = true;
      ch.subscribers.clear();
    }
    this.#channelsByTarget.clear();
    this.#channelsByRequest.clear();
    this.#channelsByStream.clear();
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
          this.#updateRequired = true;
          for (const ch of this.#channelsByTarget.values()) {
            this.#clearResubscribeTimer(ch);
            ch.stream = null;
            ch.subscribedMode = null;
            ch.subscribedOnTransport = null;
            this.#setStatus(ch, "update-required", "Update required for media streaming.");
          }
          return;
        }
        for (const ch of this.#channelsByTarget.values()) {
          this.#clearResubscribeTimer(ch);
          ch.stream = null;
          ch.subscribedMode = null;
          ch.subscribedOnTransport = null;
          if (ch.status !== "asleep") {
            this.#setStatus(ch, "connecting");
          }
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

  #onMessage(raw: Uint8Array): void {
    let peek: ReturnType<typeof peekMediaRecord>;
    try {
      peek = peekMediaRecord(raw);
    } catch (error) {
      if (error instanceof MediaWireVersionError) {
        this.#updateRequired = true;
        this.#transport?.close(updateRequiredCloseCode, "Unsupported media wire version");
      }
      return;
    }

    // Fast path: FRAME (zero JSON, zero payload copy)
    if (peek.type === MediaRecordType.FRAME) {
      const ch = this.#channelsByStream.get(peek.stream);
      if (!ch || ch.closed) return;
      const header = readFrameHeader(raw);
      ch.have = {
        epoch: header.epoch,
        sequence: header.sequence,
        ...(ch.instanceId !== undefined ? { instanceId: ch.instanceId } : {}),
      };
      const payload = raw.subarray(40);
      for (const sub of ch.subscribers) {
        if (!sub.closed) sub.callbacks.onFrame?.(header, payload);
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
        // If stream instance changed, invalidate any stale `have` cursor from prior instance
        // and notify subscribers so decoder-side dedupe cursors do not drop a fresh stream's frames.
        const instanceChanged =
          record.body.instanceId !== undefined &&
          ch.instanceId !== undefined &&
          record.body.instanceId !== ch.instanceId;
        if (instanceChanged) {
          ch.have = undefined;
          ch.lastConfig = null;
        }
        ch.instanceId = record.body.instanceId;
        ch.stream = record.stream;
        ch.resubscribeAttempts = 0;
        this.#channelsByStream.set(record.stream, ch);
        if (instanceChanged) {
          for (const sub of ch.subscribers) {
            if (!sub.closed) sub.callbacks.onStreamReset?.();
          }
        }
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
        this.#setStatus(ch, mapLifecycleState(record.body.state), record.body.reason);
        if (record.body.state === "live" && record.body.caughtUp === true) {
          for (const sub of ch.subscribers) {
            if (!sub.closed) sub.callbacks.onCaughtUp?.(record.body.epoch);
          }
        }
        return;
      }
      case MediaRecordType.REPLAY_THROUGH: {
        const ch = this.#channelsByStream.get(record.stream);
        if (!ch || ch.closed) return;
        for (const sub of ch.subscribers) {
          if (!sub.closed) sub.callbacks.onReplayThrough?.(record.body);
        }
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
        if (ch.stream !== null) {
          this.#channelsByStream.delete(ch.stream);
        }
        ch.stream = null;
        ch.have = undefined;
        ch.instanceId = undefined;
        ch.lastConfig = null;
        ch.subscribedMode = null;
        ch.subscribedOnTransport = null;
        for (const sub of ch.subscribers) {
          if (!sub.closed) sub.callbacks.onStreamReset?.();
        }

        const retryable =
          record.body.tryAgain === true ||
          record.body.code === retryableCloseCode ||
          (record.body.reason !== undefined && retryableCloseReasons.has(record.body.reason));

        if (retryable && !this.#paused && !this.#disposed && !this.#updateRequired) {
          this.#setStatus(ch, "connecting", record.body.reason);
          this.#scheduleResubscribe(ch);
        } else {
          this.#setStatus(ch, "unavailable", record.body.reason);
        }
        return;
      }
      default:
        return;
    }
  }

  #effectiveMode(ch: SharedStreamChannel): "control" | "watch" {
    for (const s of ch.subscribers) {
      if (s.mode === "control") return "control";
    }
    return "watch";
  }

  #effectiveMaxLongSide(ch: SharedStreamChannel): number | undefined {
    const subs = [...ch.subscribers];
    const controls = subs.filter((s) => s.mode === "control");
    const drivers = controls.length > 0 ? controls : subs;
    let best: number | undefined;
    for (const s of drivers) {
      if (s.maxLongSide !== undefined && (best === undefined || s.maxLongSide > best)) {
        best = s.maxLongSide;
      }
    }
    return best;
  }

  #syncChannelRate(ch: SharedStreamChannel): void {
    const next = this.#effectiveMaxLongSide(ch);
    if (next === undefined || next === ch.lastSentMaxLongSide) return;
    ch.lastSentMaxLongSide = next;
    if (ch.stream !== null && this.#transport?.readyState === "open") {
      this.#transport.send(
        encodeRateRecord({
          stream: ch.stream,
          maxBitrateBps: 0,
          maxFps: 0,
          maxLongSide: next,
        }),
      );
    }
  }

  #flushChannelAck(ch: SharedStreamChannel, epoch: number, sequence: number): void {
    if (ch.stream === null || this.#transport?.readyState !== "open") return;
    if (ch.subscribers.size <= 1) {
      this.#transport.send(encodeAckRecord(ch.stream, epoch, sequence));
      return;
    }
    // With multiple local subscribers on one stream, ACK the minimum across subscribers
    // that have acked so a fast thumbnail never outruns the main viewport.
    let minAck: { epoch: number; sequence: number } = { epoch, sequence };
    for (const s of ch.subscribers) {
      if (s.lastAck && compareEpochSeq(s.lastAck, minAck) < 0) {
        minAck = s.lastAck;
      }
    }
    this.#transport.send(encodeAckRecord(ch.stream, minAck.epoch, minAck.sequence));
  }

  #resubscribeInPlace(ch: SharedStreamChannel, includeHave: boolean): void {
    if (!this.#transport || this.#transport.readyState !== "open") return;
    this.#clearResubscribeTimer(ch);
    this.#channelsByRequest.delete(ch.requestId);
    ch.requestId = `req_${this.#nextId++}`;
    this.#channelsByRequest.set(ch.requestId, ch);
    this.#sendSubscribe(ch, includeHave);
  }

  #sendSubscribe(ch: SharedStreamChannel, includeHave = true): void {
    if (!this.#transport || this.#transport.readyState !== "open") return;
    ch.subscribedOnTransport = this.#transport;
    const mode = this.#effectiveMode(ch);
    ch.subscribedMode = mode;
    const maxLongSide = this.#effectiveMaxLongSide(ch);
    ch.lastSentMaxLongSide = maxLongSide;
    this.#transport.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: ch.requestId,
          sessionId: ch.sessionId,
          surfaceId: ch.surfaceId,
          mode,
          ...(includeHave && ch.have ? { have: ch.have } : {}),
          ...(maxLongSide !== undefined ? { maxLongSide } : {}),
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
      this.#channelsByRequest.delete(ch.requestId);
      ch.requestId = `req_${this.#nextId++}`;
      this.#channelsByRequest.set(ch.requestId, ch);
      if (this.#transport?.readyState === "open") {
        this.#sendSubscribe(ch);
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

  #setStatus(ch: SharedStreamChannel, status: MediaSubscriptionStatus, reason?: string): void {
    if (ch.status === status && ch.reason === reason && reason === undefined) return;
    ch.status = status;
    ch.reason = reason;
    for (const sub of ch.subscribers) {
      if (!sub.closed) sub.callbacks.onStatus?.(status, reason);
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

function mapLifecycleState(state: MediaStreamLifecycleState): MediaSubscriptionStatus {
  switch (state) {
    case "starting":
      return "starting";
    case "live":
      return "live";
    case "asleep":
      return "asleep";
    case "paused":
      return "paused";
    case "stopped":
    case "failed":
      return "unavailable";
  }
}
