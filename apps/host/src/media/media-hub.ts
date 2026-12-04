/**
 * Unified zero-copy binary MediaHub on the Host.
 *
 * Manages:
 * - Persistent multiplexed Runner media uplinks (`/internal/v1/media`) and
 *   in-process local producers (`attachLocalProducer`).
 * - Persistent multiplexed Viewer media downlinks (`/v1/media`), one shared
 *   BBR-style `MediaLinkEstimator` per viewer link.
 * - Per-stream 4 MiB GOP ring (`MediaGopRing`) storing verbatim received wire
 *   buffers so fan-out to N viewers performs zero payload copies, zero JSON
 *   encoding, and zero Zod parsing on the frame hot path.
 * - Instant `REPLAY_THROUGH` join/reconnect and `have=(epoch, seq)` delta resume.
 * - Bounded warm linger after last viewer leaves so returning within 20s gets
 *   an instant picture without cold-starting capture.
 */

import { randomUUID } from "node:crypto";
import type { UserId } from "@opensteer/core";
import { OpensteerError } from "@opensteer/core";
import {
  MEDIA_INITIAL_BITRATE_BPS,
  MEDIA_MAX_BITRATE_BPS,
  MediaGopRing,
  MediaLinkEstimator,
  MediaRecordType,
  MediaWireVersionError,
  ViewerStreamPacer,
  decodeMediaRecord,
  encodeAckRecord,
  encodeControlRecord,
  encodeKeyReqRecord,
  encodeRateRecord,
  isKeyFrame,
  legibleLongSide,
  peekMediaRecord,
  readAckRecord,
  readFrameHeader,
  readKeyReqRecord,
  readPosterRecord,
  readRateRecord,
  type CachedMediaFrame,
  type MediaCodecValue,
  type MediaStreamLifecycleState,
} from "@opensteer/media";
import type { MediaUplinkTicketClaims } from "@opensteer/protocol/browser-relay";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import type { WebSocket } from "ws";
import { installWebSocketLiveness } from "../server/websocket-liveness.js";

export const mediaCloseCodes = {
  ended: 1000,
  hostShutdown: 1001,
  loginEnded: 1008,
  tooLarge: 1009,
  tryAgain: 1013,
  protocolViolation: 4002,
  accessEnded: 4003,
  updateRequired: 4010,
} as const;

const defaultWarmLingerMs = 20_000;
const defaultMaxWarmPerProducer = 4;
const defaultFirstFrameTimeoutMs = 15_000;
const defaultProducerGraceMs = 5_000;
const defaultRefreshCoalesceMs = 300;
const defaultMaxSocketBufferedBytes = 8 * 1_024 * 1_024;
const defaultRoundTripPingMs = 2_000;
const defaultDrivingWindowMs = 10_000;
const defaultProfileHysteresisMs = 400;
const defaultMaxLongSide = 2560;
const defaultMinLongSide = 256;
const defaultHardMaxLongSide = 3840;
const defaultMaxFps = 60;
const defaultMaxPendingSubscribesPerViewer = 32;
const defaultMaxSubscriptionsPerViewer = 64;

const retryableTeardownReasons = new Set([
  "producer-lost",
  "uplink-closed",
  "first-frame-timeout",
  "slow-viewer",
  "producer-start-failed",
  "invalid-media-record",
  "epoch-exhausted",
]);

function clampLongSide(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return defaultMaxLongSide;
  return Math.max(defaultMinLongSide, Math.min(defaultHardMaxLongSide, Math.round(value)));
}

export interface MediaViewerIdentity {
  readonly userId: UserId;
  readonly authSessionId: string;
}

export type MediaViewerAuthorization =
  | {
      readonly allowed: true;
      readonly targetKey: string;
      readonly producerId: string;
      readonly state: "live" | "asleep" | "starting";
      readonly codecHint?: MediaCodecValue;
      readonly documentId?: string | null;
      /** Optional hold disposer (e.g. pooled browser viewing hold) invoked when the subscription detaches. */
      readonly onDetached?: () => void;
    }
  | {
      readonly allowed: false;
      readonly code: number;
      readonly reason: string;
    };

export interface MediaProducerSink {
  send(record: Uint8Array): void;
  close(code: number, reason: string): void;
}

export interface MediaStartProducerRequest {
  readonly stream: number;
  readonly targetKey: string;
  readonly sessionId: string;
  readonly surfaceId: string;
  readonly producerId: string;
  readonly maxLongSide: number;
  readonly maxBitrateBps: number;
  readonly maxFps: number;
  readonly minGeneration?: number;
}

export interface MediaStopProducerRequest {
  readonly stream: number;
  readonly targetKey: string;
  readonly sessionId: string;
  readonly surfaceId: string;
  readonly producerId: string;
}

export interface MediaHubOptions {
  readonly authorizeViewer: (input: {
    readonly userId: UserId;
    readonly sessionId: string;
    readonly surfaceId: string;
    readonly mode: "control" | "watch";
    readonly reauthorize?: boolean;
  }) => Promise<MediaViewerAuthorization>;
  readonly startProducer: (request: MediaStartProducerRequest) => Promise<void>;
  readonly stopProducer: (request: MediaStopProducerRequest) => Promise<void>;
  readonly verifyUplinkTicket?: (ticket: string) => MediaUplinkTicketClaims;
  readonly isUplinkCurrent?: (claims: MediaUplinkTicketClaims) => boolean;
  readonly onPoster?: (input: {
    readonly sessionId: string;
    readonly surfaceId: string;
    readonly documentId: string | null;
    readonly payload: Uint8Array;
    readonly width: number;
    readonly height: number;
  }) => void;
  readonly onLog?: (event: string, fields?: Readonly<Record<string, unknown>>) => void;
  readonly now?: () => number;
  readonly warmLingerMs?: number;
  readonly maxWarmPerProducer?: number;
  readonly firstFrameTimeoutMs?: number;
  readonly producerGraceMs?: number;
}

interface ProducerConnection {
  readonly producerId: string;
  readonly sink: MediaProducerSink;
  readonly claims: MediaUplinkTicketClaims | null;
}

interface ViewerConnection {
  readonly id: number;
  readonly identity: MediaViewerIdentity;
  readonly socket: WebSocket;
  readonly link: MediaLinkEstimator;
  readonly subscriptions: Map<number, ViewerSubscription>;
  readonly pendingRequests: Set<string>;
  ping: { readonly payload: string; readonly atMs: number } | null;
  pingedAtMs: number;
  closed: boolean;
}

interface ViewerSubscription {
  readonly viewer: ViewerConnection;
  readonly stream: MediaStreamEntry;
  readonly requestId: string;
  readonly mode: "control" | "watch";
  readonly pacer: ViewerStreamPacer;
  readonly onDetached?: (() => void) | undefined;
  maxLongSide: number;
  lastInputAtMs: number;
  hasLiveFrame: boolean;
}

interface MediaStreamEntry {
  readonly handle: number;
  readonly instanceId: string;
  readonly targetKey: string;
  readonly sessionId: string;
  readonly surfaceId: string;
  readonly producerId: string;
  documentId: string | null;
  codec: MediaCodecValue | undefined;
  state: MediaStreamLifecycleState;
  epoch: number;
  minGeneration: number;
  lastSequence: number;
  firstFrameReceived: boolean;
  firstFrameDeadlineMs: number | null;
  producerGraceUntilMs: number | null;
  producerStarted: boolean;
  warmExpiresAtMs: number | null;
  refreshAtMs: number;
  refreshPendingAtMs: number | null;
  maxBitrateBps: number;
  maxFps: number;
  maxLongSide: number;
  bitrateAtMs: number;
  profileAtMs: number | null;
  readonly ring: MediaGopRing;
  readonly subscribers: Set<ViewerSubscription>;
}

export class MediaHub {
  readonly #options: MediaHubOptions;
  readonly #now: () => number;
  readonly #warmLingerMs: number;
  readonly #maxWarmPerProducer: number;
  readonly #firstFrameTimeoutMs: number;
  readonly #producerGraceMs: number;

  readonly #producers = new Map<string, ProducerConnection>();
  readonly #activeAuxStreams = new Map<string, string>();
  readonly #streamsByHandle = new Map<number, MediaStreamEntry>();
  readonly #streamsByTarget = new Map<string, MediaStreamEntry>();
  readonly #viewers = new Set<ViewerConnection>();
  readonly #viewersBySocket = new Map<WebSocket, ViewerConnection>();
  readonly #claimedNonces = new Set<string>();

  #nextHandle = 1;
  #nextViewerId = 1;
  #timer: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  constructor(options: MediaHubOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => performance.now());
    this.#warmLingerMs = options.warmLingerMs ?? defaultWarmLingerMs;
    this.#maxWarmPerProducer = options.maxWarmPerProducer ?? defaultMaxWarmPerProducer;
    this.#firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? defaultFirstFrameTimeoutMs;
    this.#producerGraceMs = options.producerGraceMs ?? defaultProducerGraceMs;
  }

  get streamCount(): number {
    return this.#streamsByHandle.size;
  }

  get viewerCount(): number {
    return this.#viewers.size;
  }

  /** Claims a single-use Runner uplink ticket before HTTP→WS upgrade. */
  claimUplinkTicket(ticket: string): MediaUplinkTicketClaims {
    if (this.#closed || !this.#options.verifyUplinkTicket) {
      throw new OpensteerError({ code: "forbidden", message: "Media uplink is unavailable." });
    }
    const claims = this.#options.verifyUplinkTicket(ticket);
    if (this.#options.isUplinkCurrent && !this.#options.isUplinkCurrent(claims)) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Media uplink fence is no longer live.",
      });
    }
    if (this.#claimedNonces.has(claims.nonce)) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Media uplink ticket already claimed.",
      });
    }
    this.#claimedNonces.add(claims.nonce);
    return claims;
  }

  failUplinkTicket(claims: MediaUplinkTicketClaims): void {
    this.#claimedNonces.delete(claims.nonce);
  }

  /** Attaches an authenticated Runner binary media uplink WebSocket. */
  attachUplinkSocket(claims: MediaUplinkTicketClaims, socket: WebSocket): void {
    this.#claimedNonces.delete(claims.nonce);
    if (this.#closed || (this.#options.isUplinkCurrent && !this.#options.isUplinkCurrent(claims))) {
      socket.close(mediaCloseCodes.accessEnded, "Media uplink ended");
      return;
    }

    const producerId = claims.runnerId;
    const previous = this.#producers.get(producerId);
    if (previous) {
      previous.sink.close(mediaCloseCodes.tryAgain, "Superseded by newer media uplink");
      this.#producers.delete(producerId);
    }

    installWebSocketLiveness(socket);
    const conn: ProducerConnection = {
      producerId,
      claims,
      sink: {
        send: (record) => this.#sendBinary(socket, record),
        close: (code, reason) => {
          if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
            socket.close(code, reason);
          }
        },
      },
    };
    this.#producers.set(producerId, conn);

    // Restart any streams in uplink grace (or active) with a strictly monotonic generation
    // and a fresh first-frame deadline so Runner/TabStream disconnects can never freeze viewers.
    const attachedNow = this.#now();
    for (const stream of Array.from(this.#streamsByHandle.values())) {
      if (stream.producerId !== producerId || !stream.producerStarted) continue;
      if (stream.subscribers.size === 0) {
        this.#teardownStream(stream, "uplink-reconnected-no-viewers", false);
        continue;
      }
      this.#restartProducerStream(stream, attachedNow);
    }

    socket.on("message", (raw, binary) => {
      if (this.#producers.get(producerId) !== conn) return;
      if (!binary) {
        socket.close(mediaCloseCodes.protocolViolation, "Binary media frames required");
        return;
      }
      if (this.#options.isUplinkCurrent && !this.#options.isUplinkCurrent(claims)) {
        socket.close(mediaCloseCodes.accessEnded, "Media uplink fence ended");
        return;
      }
      // Copy into an exact-size Uint8Array so MediaGopRing never retains Node/ws receive slabs.
      const view = rawDataBuffer(raw);
      const exact = new Uint8Array(view.byteLength);
      exact.set(view);
      this.ingestProducerRecord(producerId, exact);
    });

    const onEnd = () => {
      if (this.#producers.get(producerId) !== conn) return;
      this.#producers.delete(producerId);
      this.#enterProducerGrace(producerId, "uplink-closed");
    };
    socket.once("close", onEnd);
    socket.once("error", onEnd);
  }

  /**
   * Attaches an in-process producer (for ManagedPool, local runtimes, and tests).
   * Returns a disposer that detaches the producer.
   */
  attachLocalProducer(producerId: string, sink: MediaProducerSink): () => void {
    const conn: ProducerConnection = { producerId, sink, claims: null };
    this.#producers.set(producerId, conn);
    return () => {
      if (this.#producers.get(producerId) === conn) {
        this.#producers.delete(producerId);
      }
    };
  }

  /**
   * Ingests one raw binary record from a producer (either WS uplink or local).
   * Hot path for `FRAME`: reads 6 integers, stores exact buffer in GOP ring,
   * sends exact buffer to each viewer with credit, replies with 16-byte ACK.
   */
  ingestProducerRecord(producerId: string, raw: Uint8Array): void {
    const conn = this.#producers.get(producerId);
    if (!conn) return;
    let peek: ReturnType<typeof peekMediaRecord>;
    try {
      peek = peekMediaRecord(raw);
    } catch (error) {
      const code =
        error instanceof MediaWireVersionError
          ? mediaCloseCodes.updateRequired
          : mediaCloseCodes.protocolViolation;
      conn.sink.close(code, error instanceof Error ? error.message : "Invalid media record");
      return;
    }

    const stream = this.#streamsByHandle.get(peek.stream);
    if (!stream || stream.producerId !== producerId) {
      // Reply with CLOSE(unknown-stream) for any non-CLOSE record from an orphaned
      // Runner TabStream so it stops capture and releases sleep protection immediately.
      if (peek.type !== MediaRecordType.CLOSE && peek.stream > 0) {
        conn.sink.send(
          encodeControlRecord({
            type: MediaRecordType.CLOSE,
            stream: peek.stream,
            body: { reason: "unknown-stream" },
          }),
        );
      }
      return;
    }

    const now = this.#now();

    try {
      switch (peek.type) {
        case MediaRecordType.FRAME:
          this.#handleProducerFrame(conn, stream, raw, now);
          return;
        case MediaRecordType.CONFIG:
          this.#handleProducerConfig(stream, raw);
          return;
        case MediaRecordType.POSTER:
          this.#handleProducerPoster(stream, raw);
          return;
        case MediaRecordType.STATE:
          this.#handleProducerState(stream, raw);
          return;
        case MediaRecordType.OPEN: {
          const rec = decodeMediaRecord(raw);
          if (rec.type === MediaRecordType.OPEN && rec.body.codec !== undefined) {
            stream.codec = rec.body.codec;
          }
          return;
        }
        case MediaRecordType.CLOSE: {
          const rec = decodeMediaRecord(raw);
          const reason =
            rec.type === MediaRecordType.CLOSE
              ? (rec.body.reason ?? "producer-closed")
              : "producer-closed";
          this.#teardownStream(stream, reason, false);
          return;
        }
        default:
          return;
      }
    } catch (error) {
      this.#options.onLog?.("media.producer.invalid-record", {
        producerId,
        stream: stream.handle,
        error: error instanceof Error ? error.message : String(error),
      });
      this.#teardownStream(stream, "invalid-media-record", true);
    }
  }

  /** Attaches an authenticated Viewer binary media WebSocket (`/v1/media`). */
  attachViewerSocket(socket: WebSocket, identity: MediaViewerIdentity): void {
    if (this.#closed) {
      socket.close(mediaCloseCodes.hostShutdown, "Host stopping");
      return;
    }
    installWebSocketLiveness(socket);
    const viewer: ViewerConnection = {
      id: this.#nextViewerId++,
      identity,
      socket,
      link: new MediaLinkEstimator(),
      subscriptions: new Map(),
      pendingRequests: new Set(),
      ping: null,
      pingedAtMs: -Infinity,
      closed: false,
    };
    this.#viewers.add(viewer);
    this.#viewersBySocket.set(socket, viewer);

    socket.on("pong", (data: Buffer) => {
      if (viewer.ping && viewer.ping.payload === data.toString()) {
        viewer.link.roundTrip(this.#now() - viewer.ping.atMs, this.#now());
        viewer.ping = null;
      }
    });
    this.#pingViewer(viewer);

    socket.on("message", (raw, binary) => {
      if (viewer.closed) return;
      if (!binary) {
        socket.close(mediaCloseCodes.protocolViolation, "Binary media records required");
        return;
      }
      this.#handleViewerRecord(viewer, rawDataBuffer(raw));
    });

    const cleanup = () => {
      if (viewer.closed) return;
      viewer.closed = true;
      this.#viewers.delete(viewer);
      this.#viewersBySocket.delete(socket);
      for (const sub of Array.from(viewer.subscriptions.values())) {
        this.#removeSubscription(sub);
      }
      viewer.subscriptions.clear();
      viewer.pendingRequests.clear();
    };
    socket.once("close", cleanup);
    socket.once("error", cleanup);
  }

  /** Marks that `userId` sent interactive input on `(sessionId, surfaceId)` so their link drives rate. */
  markViewerInput(userId: UserId, sessionId: string, surfaceId: string): void {
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (!stream) return;
    const now = this.#now();
    for (const sub of stream.subscribers) {
      if (sub.viewer.identity.userId === userId) {
        sub.lastInputAtMs = now;
      }
    }
  }

  /** Updates the tab's document ID (for `TabStills` poster correlation). */
  setTargetDocument(sessionId: string, surfaceId: string, documentId: string | null): void {
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (stream) stream.documentId = documentId;
  }

  /** Transitions a tab to asleep: stops capture immediately and sends `STATE asleep` + cached poster. */
  notifyTargetAsleep(sessionId: string, surfaceId: string): void {
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (!stream || stream.state === "asleep") return;
    stream.state = "asleep";
    stream.warmExpiresAtMs = null;
    stream.firstFrameDeadlineMs = null;
    stream.producerGraceUntilMs = null;
    stream.ring.clearFrames();
    if (stream.producerStarted) {
      stream.producerStarted = false;
      this.#stopProducer(stream);
    }
    const stateRecord = encodeControlRecord({
      type: MediaRecordType.STATE,
      stream: stream.handle,
      body: { state: "asleep", epoch: stream.epoch },
    });
    for (const sub of stream.subscribers) {
      sub.pacer.invalidateToKey();
      this.#sendBinary(sub.viewer.socket, stateRecord);
      if (stream.ring.posterRecord) {
        this.#sendBinary(sub.viewer.socket, stream.ring.posterRecord);
      }
    }
  }

  /** Transitions a previously asleep tab back to live streaming if viewers are still attached. */
  notifyTargetAwake(sessionId: string, surfaceId: string): void {
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (!stream || stream.state !== "asleep") return;
    if (stream.subscribers.size === 0) {
      this.#teardownStream(stream, "awoke-no-viewers", false);
      return;
    }
    this.#restartProducerStream(stream, this.#now());
  }

  /** Ends a single target stream (e.g. tab closed) and notifies subscribed viewers. */
  notifyTargetClosed(sessionId: string, surfaceId: string, reason = "tab-closed"): void {
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (!stream) return;
    this.#teardownStream(stream, reason, true);
  }

  /** Ends all streams belonging to a browser session. */
  notifySessionEnded(sessionId: string, reason = "session-ended"): void {
    for (const stream of Array.from(this.#streamsByHandle.values())) {
      if (stream.sessionId === sessionId) {
        this.#teardownStream(stream, reason, true);
      }
    }
  }

  /** Records the currently active browser auxiliary stream fence for a Runner producer. */
  notifyProducerAttached(producerId: string, auxiliaryStreamId: string): void {
    this.#activeAuxStreams.set(producerId, auxiliaryStreamId);
  }

  /** Handles loss of a producer's browser auxiliary connection (fenced by `auxiliaryStreamId`). */
  notifyProducerLost(
    producerId: string,
    reason = "producer-lost",
    auxiliaryStreamId?: string,
  ): void {
    if (auxiliaryStreamId !== undefined) {
      const current = this.#activeAuxStreams.get(producerId);
      if (current !== undefined && current !== auxiliaryStreamId) {
        return;
      }
      if (current === auxiliaryStreamId) {
        this.#activeAuxStreams.delete(producerId);
      }
    }
    const active = this.#producers.get(producerId);
    if (
      active &&
      (auxiliaryStreamId === undefined || active.claims?.auxiliaryStreamId === auxiliaryStreamId)
    ) {
      this.#producers.delete(producerId);
      active.sink.close(
        reason === "revoked" ? mediaCloseCodes.accessEnded : mediaCloseCodes.tryAgain,
        reason === "revoked" ? "Media uplink revoked" : "Media uplink ended",
      );
    }
    if (reason === "revoked") {
      for (const stream of Array.from(this.#streamsByHandle.values())) {
        if (stream.producerId === producerId) {
          this.#teardownStream(stream, "revoked", false, mediaCloseCodes.accessEnded);
        }
      }
      return;
    }
    this.#enterProducerGrace(producerId, reason);
  }

  /** Closes every viewer media socket belonging to an ended/expired login session immediately. */
  closeAuthSession(authSessionId: string): void {
    for (const viewer of Array.from(this.#viewers)) {
      if (viewer.identity.authSessionId !== authSessionId) continue;
      viewer.socket.close(mediaCloseCodes.loginEnded, "Media login ended");
    }
  }

  /** Re-validates every active subscription on `socket` (called periodically by `media-routes.ts`). */
  async reauthorizeViewer(socket: WebSocket): Promise<void> {
    const viewer = this.#viewersBySocket.get(socket);
    if (!viewer || viewer.closed) return;
    const subs = Array.from(viewer.subscriptions.values());
    for (const sub of subs) {
      if (viewer.closed) return;
      let auth: MediaViewerAuthorization;
      try {
        auth = await this.#options.authorizeViewer({
          userId: viewer.identity.userId,
          sessionId: sub.stream.sessionId,
          surfaceId: sub.stream.surfaceId,
          mode: sub.mode,
          reauthorize: true,
        });
      } catch {
        continue;
      }
      if (auth.allowed) {
        auth.onDetached?.();
        continue;
      }
      if (viewer.closed) return;
      if (auth.code !== mediaCloseCodes.tryAgain) {
        this.#sendBinary(
          viewer.socket,
          encodeControlRecord({
            type: MediaRecordType.CLOSE,
            stream: sub.stream.handle,
            body: { reason: auth.reason, code: auth.code },
          }),
        );
        this.#removeSubscription(sub);
      }
    }
  }

  /** Periodic 100ms sweep (also directly callable in fake-clock tests). */
  sweep(): void {
    const now = this.#now();
    for (const stream of Array.from(this.#streamsByHandle.values())) {
      // 1. Warm linger expiration
      if (stream.warmExpiresAtMs !== null && now >= stream.warmExpiresAtMs) {
        this.#teardownStream(stream, "warm-expired", true);
        continue;
      }
      // 1b. Producer uplink grace expiration
      if (stream.producerGraceUntilMs !== null && now >= stream.producerGraceUntilMs) {
        this.#teardownStream(stream, "producer-lost", true);
        continue;
      }
      // 2. First-frame startup deadline
      if (
        stream.producerStarted &&
        !stream.firstFrameReceived &&
        stream.firstFrameDeadlineMs !== null &&
        now >= stream.firstFrameDeadlineMs
      ) {
        this.#teardownStream(stream, "first-frame-timeout", true);
        continue;
      }
      // 3. Per-viewer stall & persistent-slow checks
      let anyWaiting = false;
      for (const sub of Array.from(stream.subscribers)) {
        sub.pacer.sweep(now);
        if (sub.pacer.waitingForKey) anyWaiting = true;
        if (sub.pacer.isPersistentlySlow(now)) {
          this.#sendBinary(
            sub.viewer.socket,
            encodeControlRecord({
              type: MediaRecordType.CLOSE,
              stream: stream.handle,
              body: { reason: "slow-viewer", code: mediaCloseCodes.tryAgain, tryAgain: true },
            }),
          );
          this.#removeSubscription(sub);
        }
      }
      // 4. Coalesced KEYREQ flush
      if (
        stream.state === "live" &&
        stream.refreshPendingAtMs !== null &&
        anyWaiting &&
        now >= stream.refreshPendingAtMs
      ) {
        this.#requestProducerKeyframe(stream, now);
      } else if (!anyWaiting) {
        stream.refreshPendingAtMs = null;
      }
      // 5. Resolution hysteresis & adaptive bitrate propagation
      this.#reconcileRate(stream, now);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    for (const stream of Array.from(this.#streamsByHandle.values())) {
      this.#teardownStream(stream, "host-shutdown", false);
    }
    for (const viewer of Array.from(this.#viewers)) {
      viewer.socket.close(mediaCloseCodes.hostShutdown, "Host stopping");
    }
    this.#viewers.clear();
    for (const prod of Array.from(this.#producers.values())) {
      prod.sink.close(mediaCloseCodes.hostShutdown, "Host stopping");
    }
    this.#producers.clear();
  }

  // ---------------------------------------------------------------------------
  // Producer record handlers (hot path)
  // ---------------------------------------------------------------------------

  #handleProducerFrame(
    conn: ProducerConnection,
    stream: MediaStreamEntry,
    raw: Uint8Array,
    now: number,
  ): void {
    // Ignore late frames after a tab went asleep or its producer was stopped.
    if (!stream.producerStarted || stream.state === "asleep") return;

    const header = readFrameHeader(raw);
    const staleGeneration = stream.minGeneration > 0 && header.epoch >>> 16 < stream.minGeneration;
    if (staleGeneration || header.epoch < stream.epoch) {
      // Silently drop and ACK in-flight frames from a prior epoch/generation (e.g.
      // during a sleep->wake or Personal Desktop stream restart) so they cannot tear
      // down the restarted stream or prematurely satisfy `firstFrameReceived`.
      conn.sink.send(encodeAckRecord(stream.handle, header.epoch, header.sequence));
      return;
    }
    if (header.epoch === stream.epoch && header.sequence <= stream.lastSequence) {
      throw new Error(
        `Non-monotonic frame (epoch=${header.epoch}, seq=${header.sequence} <= ${stream.lastSequence})`,
      );
    }
    const key = isKeyFrame(header);
    stream.codec = header.codec;
    stream.producerGraceUntilMs = null;

    if (header.epoch > stream.epoch) {
      stream.epoch = header.epoch;
      stream.lastSequence = 0;
      stream.ring.clearFrames();
      for (const sub of stream.subscribers) {
        sub.pacer.onEpochChanged(header.epoch);
        sub.pacer.invalidateToKey();
      }
    }
    stream.lastSequence = header.sequence;

    // Discard pre-first-key deltas on cold start
    if (!stream.firstFrameReceived && !key) {
      conn.sink.send(encodeAckRecord(stream.handle, header.epoch, header.sequence));
      return;
    }

    if (!stream.firstFrameReceived) {
      stream.firstFrameReceived = true;
      stream.firstFrameDeadlineMs = null;
    }

    if (stream.state !== "live") {
      stream.state = "live";
      const liveState = encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: stream.handle,
        body: { state: "live", epoch: header.epoch },
      });
      for (const sub of stream.subscribers) {
        this.#sendBinary(sub.viewer.socket, liveState);
      }
    }

    if (key) {
      stream.refreshPendingAtMs = null;
    }

    const { overflowed } = stream.ring.push(header, raw);
    if (overflowed) {
      for (const sub of stream.subscribers) {
        if (sub.pacer.replaying) sub.pacer.invalidateToKey();
      }
    }

    // Feed JPEG frames (Linux Playwright) to TabStills lazily
    if (header.codec === 2 && this.#options.onPoster) {
      this.#options.onPoster({
        sessionId: stream.sessionId,
        surfaceId: stream.surfaceId,
        documentId: stream.documentId,
        payload: raw.subarray(40),
        width: header.width,
        height: header.height,
      });
    }

    const cached: CachedMediaFrame = {
      epoch: header.epoch,
      sequence: header.sequence,
      keySequence: header.keySequence,
      key,
      bytes: raw,
    };

    let needsRefresh = false;
    for (const sub of stream.subscribers) {
      // Ensure subscriber received current epoch's CONFIG before its first frame of that epoch.
      if (
        stream.ring.configRecord &&
        stream.ring.configEpoch === header.epoch &&
        sub.pacer.lastSentConfigEpoch !== header.epoch
      ) {
        this.#sendBinary(sub.viewer.socket, stream.ring.configRecord);
        sub.pacer.markConfigSent(header.epoch);
      }
      const decision = sub.pacer.onLiveFrame(cached, stream.ring, now);
      for (const frame of decision.frames) {
        sub.hasLiveFrame = true;
        this.#sendBinary(sub.viewer.socket, frame.bytes);
      }
      if (decision.needsRefresh) needsRefresh = true;
    }

    if (needsRefresh) {
      this.#requestProducerKeyframe(stream, now);
    }

    // Acknowledge immediately to producer uplink so producer credit advances without waiting for viewers.
    conn.sink.send(encodeAckRecord(stream.handle, header.epoch, header.sequence));
  }

  #handleProducerConfig(stream: MediaStreamEntry, raw: Uint8Array): void {
    if (!stream.producerStarted || stream.state === "asleep") return;
    const rec = decodeMediaRecord(raw);
    if (rec.type !== MediaRecordType.CONFIG) return;
    const epoch = rec.body.epoch;
    if (epoch < stream.epoch || (stream.minGeneration > 0 && epoch >>> 16 < stream.minGeneration)) {
      return;
    }
    const epochAdvanced = epoch > stream.epoch;
    if (epochAdvanced) {
      stream.epoch = epoch;
      stream.lastSequence = 0;
    }
    stream.codec = rec.body.codec;
    stream.ring.setConfig(epoch, raw);
    for (const sub of stream.subscribers) {
      if (epochAdvanced) {
        sub.pacer.onEpochChanged(epoch);
        sub.pacer.invalidateToKey();
      }
      sub.pacer.markConfigSent(epoch);
      this.#sendBinary(sub.viewer.socket, raw);
    }
  }

  #handleProducerPoster(stream: MediaStreamEntry, raw: Uint8Array): void {
    const poster = readPosterRecord(raw);
    stream.ring.setPoster(raw);
    this.#options.onPoster?.({
      sessionId: stream.sessionId,
      surfaceId: stream.surfaceId,
      documentId: stream.documentId,
      payload: poster.payload,
      width: poster.header.width,
      height: poster.header.height,
    });
    for (const sub of stream.subscribers) {
      if (!sub.hasLiveFrame) {
        this.#sendBinary(sub.viewer.socket, raw);
      }
    }
  }

  #handleProducerState(stream: MediaStreamEntry, raw: Uint8Array): void {
    const rec = decodeMediaRecord(raw);
    if (rec.type !== MediaRecordType.STATE) return;
    if (
      rec.body.epoch < stream.epoch ||
      (stream.minGeneration > 0 && rec.body.epoch >>> 16 < stream.minGeneration)
    ) {
      return;
    }
    if (
      rec.body.state === "starting" &&
      stream.firstFrameReceived &&
      rec.body.epoch <= stream.epoch
    ) {
      return;
    }
    stream.state = rec.body.state;
    if (rec.body.state === "stopped" || rec.body.state === "failed") {
      this.#teardownStream(stream, rec.body.reason ?? rec.body.state, false);
      return;
    }
    for (const sub of stream.subscribers) {
      this.#sendBinary(sub.viewer.socket, raw);
    }
  }

  // ---------------------------------------------------------------------------
  // Viewer record handlers
  // ---------------------------------------------------------------------------

  #handleViewerRecord(viewer: ViewerConnection, raw: Uint8Array): void {
    let peek: ReturnType<typeof peekMediaRecord>;
    try {
      peek = peekMediaRecord(raw);
    } catch (error) {
      const code =
        error instanceof MediaWireVersionError
          ? mediaCloseCodes.updateRequired
          : mediaCloseCodes.protocolViolation;
      viewer.socket.close(code, error instanceof Error ? error.message : "Invalid media record");
      return;
    }

    const now = this.#now();

    try {
      switch (peek.type) {
        case MediaRecordType.ACK: {
          const ack = readAckRecord(raw);
          const sub = viewer.subscriptions.get(ack.stream);
          if (!sub) return;
          const res = sub.pacer.onAck(ack.epoch, ack.sequence, sub.stream.ring, now);
          if (sub.pacer.outstandingCount === 0) this.#pingViewer(viewer);
          if (res.configRecord) this.#sendBinary(viewer.socket, res.configRecord);
          if (res.replayThrough) {
            this.#sendBinary(
              viewer.socket,
              encodeControlRecord({
                type: MediaRecordType.REPLAY_THROUGH,
                stream: sub.stream.handle,
                body: res.replayThrough,
              }),
            );
          }
          for (const frame of res.frames) {
            sub.hasLiveFrame = true;
            this.#sendBinary(viewer.socket, frame.bytes);
          }
          if (res.needsRefresh && sub.stream.state === "live") {
            this.#requestProducerKeyframe(sub.stream, now);
          }
          this.#reconcileRate(sub.stream, now);
          return;
        }
        case MediaRecordType.KEYREQ: {
          const req = readKeyReqRecord(raw);
          const sub = viewer.subscriptions.get(req.stream);
          if (!sub) return;
          const result = sub.pacer.onKeyframeRequest(now);
          if (result.overflowed) {
            viewer.socket.close(mediaCloseCodes.tryAgain, "Decoder resets did not drain");
            return;
          }
          if (!result.accepted) return;
          // Try serving immediately from GOP ring before bothering the producer!
          const replay = sub.pacer.beginFromRing(sub.stream.ring, now);
          if (replay.started) {
            if (replay.configRecord) this.#sendBinary(viewer.socket, replay.configRecord);
            if (replay.replayThrough) {
              this.#sendBinary(
                viewer.socket,
                encodeControlRecord({
                  type: MediaRecordType.REPLAY_THROUGH,
                  stream: sub.stream.handle,
                  body: replay.replayThrough,
                }),
              );
            }
            for (const frame of replay.frames) {
              sub.hasLiveFrame = true;
              this.#sendBinary(viewer.socket, frame.bytes);
            }
          } else if (sub.stream.state === "live") {
            this.#requestProducerKeyframe(sub.stream, now);
          }
          return;
        }
        case MediaRecordType.RATE: {
          const rate = readRateRecord(raw);
          const sub = viewer.subscriptions.get(rate.stream);
          if (!sub) return;
          if (rate.maxLongSide > 0) {
            const clamped = clampLongSide(rate.maxLongSide);
            if (clamped !== sub.maxLongSide) {
              sub.maxLongSide = clamped;
              sub.stream.profileAtMs = now + defaultProfileHysteresisMs;
            }
          }
          return;
        }
        case MediaRecordType.SUBSCRIBE: {
          const rec = decodeMediaRecord(raw);
          if (rec.type !== MediaRecordType.SUBSCRIBE) return;
          void this.#handleSubscribe(viewer, rec.body);
          return;
        }
        case MediaRecordType.UNSUBSCRIBE: {
          const rec = decodeMediaRecord(raw);
          if (rec.type !== MediaRecordType.UNSUBSCRIBE) return;
          if (rec.body.requestId !== undefined) {
            viewer.pendingRequests.delete(rec.body.requestId);
          }
          if (rec.body.stream !== undefined) {
            const sub = viewer.subscriptions.get(rec.body.stream);
            if (sub && (rec.body.requestId === undefined || sub.requestId === rec.body.requestId)) {
              this.#removeSubscription(sub);
            }
          } else if (rec.body.requestId !== undefined) {
            for (const sub of Array.from(viewer.subscriptions.values())) {
              if (sub.requestId === rec.body.requestId) this.#removeSubscription(sub);
            }
          }
          return;
        }
        default:
          viewer.socket.close(mediaCloseCodes.protocolViolation, "Unexpected viewer media record");
      }
    } catch (error) {
      viewer.socket.close(
        mediaCloseCodes.protocolViolation,
        error instanceof Error ? error.message : "Invalid viewer media record",
      );
    }
  }

  async #handleSubscribe(
    viewer: ViewerConnection,
    body: {
      readonly requestId: string;
      readonly sessionId: string;
      readonly surfaceId: string;
      readonly mode: "control" | "watch";
      readonly have?: {
        readonly epoch: number;
        readonly sequence: number;
        readonly instanceId?: string;
      };
      readonly maxLongSide?: number;
    },
  ): Promise<void> {
    if (
      viewer.pendingRequests.size >= defaultMaxPendingSubscribesPerViewer ||
      viewer.subscriptions.size >= defaultMaxSubscriptionsPerViewer
    ) {
      this.#sendBinary(
        viewer.socket,
        encodeControlRecord({
          type: MediaRecordType.CLOSE,
          stream: 0,
          body: {
            requestId: body.requestId,
            reason: "Too many media subscriptions",
            code: mediaCloseCodes.tryAgain,
            tryAgain: true,
          },
        }),
      );
      return;
    }

    viewer.pendingRequests.add(body.requestId);
    let auth: MediaViewerAuthorization;
    try {
      auth = await this.#options.authorizeViewer({
        userId: viewer.identity.userId,
        sessionId: body.sessionId,
        surfaceId: body.surfaceId,
        mode: body.mode,
      });
    } catch {
      auth = { allowed: false, code: mediaCloseCodes.accessEnded, reason: "Authorization failed" };
    }

    if (viewer.closed || !viewer.pendingRequests.delete(body.requestId)) {
      if (auth.allowed) auth.onDetached?.();
      return;
    }

    if (!auth.allowed) {
      this.#sendBinary(
        viewer.socket,
        encodeControlRecord({
          type: MediaRecordType.CLOSE,
          stream: 0,
          body: {
            requestId: body.requestId,
            reason: auth.reason,
            code: auth.code,
            ...(auth.code === mediaCloseCodes.tryAgain ? { tryAgain: true } : {}),
          },
        }),
      );
      return;
    }

    const now = this.#now();
    const requestedLongSide = clampLongSide(body.maxLongSide);
    let stream = this.#streamsByTarget.get(auth.targetKey);
    if (!stream) {
      const handle = this.#nextHandle++;
      stream = {
        handle,
        instanceId: randomUUID(),
        targetKey: auth.targetKey,
        sessionId: body.sessionId,
        surfaceId: body.surfaceId,
        producerId: auth.producerId,
        documentId: auth.documentId ?? null,
        codec: auth.codecHint,
        state: auth.state === "asleep" ? "asleep" : "starting",
        epoch: 0,
        minGeneration: 0,
        lastSequence: 0,
        firstFrameReceived: false,
        firstFrameDeadlineMs: null,
        producerGraceUntilMs: null,
        producerStarted: false,
        warmExpiresAtMs: null,
        refreshAtMs: -Infinity,
        refreshPendingAtMs: null,
        maxBitrateBps: MEDIA_INITIAL_BITRATE_BPS,
        maxFps: defaultMaxFps,
        maxLongSide: requestedLongSide,
        bitrateAtMs: -Infinity,
        profileAtMs: null,
        ring: new MediaGopRing(),
        subscribers: new Set(),
      };
      this.#streamsByHandle.set(handle, stream);
      this.#streamsByTarget.set(auth.targetKey, stream);
      this.#ensureTimer();
    } else {
      // Cancel warm linger immediately on rejoin!
      stream.warmExpiresAtMs = null;
      if (auth.documentId !== undefined) stream.documentId = auth.documentId;
    }

    // Replace any prior subscription for this same stream on this viewer IN PLACE
    // without triggering warm-linger or stream teardown side effects.
    const existing = viewer.subscriptions.get(stream.handle);
    if (existing) {
      stream.subscribers.delete(existing);
      viewer.subscriptions.delete(stream.handle);
      viewer.link.forgetStream(stream.handle);
      existing.onDetached?.();
    }

    const sub: ViewerSubscription = {
      viewer,
      stream,
      requestId: body.requestId,
      mode: body.mode,
      pacer: new ViewerStreamPacer(stream.handle, viewer.link),
      ...(auth.onDetached ? { onDetached: auth.onDetached } : {}),
      maxLongSide: requestedLongSide,
      lastInputAtMs: -Infinity,
      hasLiveFrame: false,
    };
    viewer.subscriptions.set(stream.handle, sub);
    stream.subscribers.add(sub);

    // 1. Always send OPEN first on the media link so ordering is guaranteed.
    this.#sendBinary(
      viewer.socket,
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: stream.handle,
        body: {
          sessionId: stream.sessionId,
          surfaceId: stream.surfaceId,
          requestId: body.requestId,
          instanceId: stream.instanceId,
          ...(stream.codec !== undefined ? { codec: stream.codec } : {}),
        },
      }),
    );

    // 2. Sleeping tab: send STATE asleep + poster and never wake the tab.
    // Trust fresh `auth.state` when the broker says the tab is awake so a stale
    // `stream.state === "asleep"` never traps a viewer after a missed wake notice.
    const isAsleep = auth.state === "asleep" && !stream.producerStarted;
    if (isAsleep) {
      stream.state = "asleep";
      this.#sendBinary(
        viewer.socket,
        encodeControlRecord({
          type: MediaRecordType.STATE,
          stream: stream.handle,
          body: { state: "asleep", epoch: stream.epoch },
        }),
      );
      if (stream.ring.posterRecord) {
        this.#sendBinary(viewer.socket, stream.ring.posterRecord);
      }
      return;
    }
    if (stream.state === "asleep") {
      stream.state = "starting";
    }
    if (stream.producerStarted && this.#effectiveTargetLongSide(stream) !== stream.maxLongSide) {
      stream.profileAtMs = now;
    }

    // 3. Warm/live stream with GOP ring: instant delta resume (scoped to instanceId) or REPLAY_THROUGH catch-up!
    const resumed = sub.pacer.beginFromRing(stream.ring, now, body.have, stream.instanceId);
    if (resumed.started) {
      if (resumed.caughtUp) {
        sub.hasLiveFrame = true;
      }
      if (resumed.configRecord) {
        this.#sendBinary(viewer.socket, resumed.configRecord);
      }
      this.#sendBinary(
        viewer.socket,
        encodeControlRecord({
          type: MediaRecordType.STATE,
          stream: stream.handle,
          body: {
            state: "live",
            epoch: stream.epoch,
            ...(resumed.caughtUp ? { caughtUp: true } : {}),
          },
        }),
      );
      if (resumed.replayThrough) {
        this.#sendBinary(
          viewer.socket,
          encodeControlRecord({
            type: MediaRecordType.REPLAY_THROUGH,
            stream: stream.handle,
            body: resumed.replayThrough,
          }),
        );
      }
      for (const frame of resumed.frames) {
        sub.hasLiveFrame = true;
        this.#sendBinary(viewer.socket, frame.bytes);
      }
      this.#reconcileRate(stream, now);
      return;
    }

    // 4. Cold start (or ring exceeded viewer replay budget): send poster placeholder + state.
    if (stream.ring.posterRecord) {
      this.#sendBinary(viewer.socket, stream.ring.posterRecord);
    }
    this.#sendBinary(
      viewer.socket,
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: stream.handle,
        body: { state: stream.state, epoch: stream.epoch },
      }),
    );

    if (stream.producerStarted) {
      // Producer already live (ring too large for this slow viewer) -> request fresh IDR.
      if (stream.state === "live") {
        this.#requestProducerKeyframe(stream, now);
      }
      this.#reconcileRate(stream, now);
      return;
    }

    // Start producer cleanly!
    stream.producerStarted = true;
    stream.firstFrameDeadlineMs = now + this.#firstFrameTimeoutMs;
    this.#startProducer(stream);
  }

  #removeSubscription(sub: ViewerSubscription): void {
    const { viewer, stream } = sub;
    if (!stream.subscribers.delete(sub)) return;
    viewer.subscriptions.delete(stream.handle);
    viewer.link.forgetStream(stream.handle);
    sub.onDetached?.();

    if (stream.subscribers.size > 0) {
      const now = this.#now();
      if (stream.producerStarted && this.#effectiveTargetLongSide(stream) !== stream.maxLongSide) {
        stream.profileAtMs = now;
      }
      this.#reconcileRate(stream, now);
      return;
    }

    // No viewers left: enter bounded warm linger if live/starting so returning is instantaneous.
    if (!stream.producerStarted || this.#warmLingerMs <= 0) {
      this.#teardownStream(stream, "no-viewers", true);
      return;
    }

    stream.warmExpiresAtMs = this.#now() + this.#warmLingerMs;
    const warm = Array.from(this.#streamsByHandle.values())
      .filter((s) => s.producerId === stream.producerId && s.warmExpiresAtMs !== null)
      .sort((a, b) => a.warmExpiresAtMs! - b.warmExpiresAtMs!);
    for (const evicted of warm.slice(0, Math.max(0, warm.length - this.#maxWarmPerProducer))) {
      this.#teardownStream(evicted, "warm-capacity", true);
    }
  }

  #restartProducerStream(stream: MediaStreamEntry, now: number): void {
    const nextGen = Math.max(stream.minGeneration + 1, (stream.epoch >>> 16) + 1, 2);
    if (nextGen > 0xffff) {
      this.#teardownStream(stream, "epoch-exhausted", true);
      return;
    }
    stream.minGeneration = nextGen;
    stream.state = "starting";
    stream.firstFrameReceived = false;
    stream.lastSequence = 0;
    stream.warmExpiresAtMs = null;
    stream.producerGraceUntilMs = null;
    stream.firstFrameDeadlineMs = now + this.#firstFrameTimeoutMs;
    stream.producerStarted = true;
    stream.ring.clearFrames();
    const startingState = encodeControlRecord({
      type: MediaRecordType.STATE,
      stream: stream.handle,
      body: { state: "starting", epoch: stream.epoch },
    });
    for (const sub of stream.subscribers) {
      sub.pacer.invalidateToKey();
      this.#sendBinary(sub.viewer.socket, startingState);
    }
    this.#startProducer(stream);
  }

  #enterProducerGrace(producerId: string, reason: string): void {
    const now = this.#now();
    for (const stream of Array.from(this.#streamsByHandle.values())) {
      if (stream.producerId !== producerId) continue;
      if (this.#producerGraceMs <= 0 || stream.subscribers.size === 0) {
        this.#teardownStream(stream, reason, false);
        continue;
      }
      stream.producerGraceUntilMs = now + this.#producerGraceMs;
      stream.state = "starting";
      const reconnecting = encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: stream.handle,
        body: { state: "starting", epoch: stream.epoch, reason },
      });
      for (const sub of stream.subscribers) {
        this.#sendBinary(sub.viewer.socket, reconnecting);
      }
    }
  }

  #startProducer(targetStream: MediaStreamEntry): void {
    void this.#options
      .startProducer({
        stream: targetStream.handle,
        targetKey: targetStream.targetKey,
        sessionId: targetStream.sessionId,
        surfaceId: targetStream.surfaceId,
        producerId: targetStream.producerId,
        maxLongSide: targetStream.maxLongSide,
        maxBitrateBps: targetStream.maxBitrateBps,
        maxFps: targetStream.maxFps,
        ...(targetStream.minGeneration > 0 ? { minGeneration: targetStream.minGeneration } : {}),
      })
      .catch((error) => {
        if (this.#streamsByHandle.get(targetStream.handle) !== targetStream) return;
        this.#options.onLog?.("media.producer.start-failed", {
          stream: targetStream.handle,
          error: error instanceof Error ? error.message : String(error),
        });
        this.#teardownStream(targetStream, "producer-start-failed", false);
      });
  }

  #teardownStream(
    stream: MediaStreamEntry,
    reason: string,
    notifyProducer: boolean,
    explicitCode?: number,
  ): void {
    if (this.#streamsByHandle.get(stream.handle) !== stream) return;
    this.#streamsByHandle.delete(stream.handle);
    if (this.#streamsByTarget.get(stream.targetKey) === stream) {
      this.#streamsByTarget.delete(stream.targetKey);
    }

    const tryAgain = retryableTeardownReasons.has(reason);
    const closeRecord = encodeControlRecord({
      type: MediaRecordType.CLOSE,
      stream: stream.handle,
      body: {
        reason,
        ...(tryAgain
          ? { code: mediaCloseCodes.tryAgain, tryAgain: true }
          : {
              ...(explicitCode !== undefined ? { code: explicitCode } : {}),
              tryAgain: false,
            }),
      },
    });
    for (const sub of Array.from(stream.subscribers)) {
      sub.viewer.subscriptions.delete(stream.handle);
      sub.viewer.link.forgetStream(stream.handle);
      sub.onDetached?.();
      this.#sendBinary(sub.viewer.socket, closeRecord);
    }
    stream.subscribers.clear();
    stream.ring.clearAll();

    if (notifyProducer && stream.producerStarted) {
      stream.producerStarted = false;
      this.#stopProducer(stream);
    }

    if (this.#streamsByHandle.size === 0 && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  #stopProducer(stream: MediaStreamEntry): void {
    void this.#options
      .stopProducer({
        stream: stream.handle,
        targetKey: stream.targetKey,
        sessionId: stream.sessionId,
        surfaceId: stream.surfaceId,
        producerId: stream.producerId,
      })
      .catch(() => undefined);
  }

  #requestProducerKeyframe(stream: MediaStreamEntry, now: number): void {
    const earliest = stream.refreshAtMs + defaultRefreshCoalesceMs;
    if (now < earliest) {
      stream.refreshPendingAtMs = Math.min(stream.refreshPendingAtMs ?? Infinity, earliest);
      return;
    }
    stream.refreshAtMs = now;
    stream.refreshPendingAtMs = null;
    const prod = this.#producers.get(stream.producerId);
    if (prod) {
      prod.sink.send(encodeKeyReqRecord(stream.handle, stream.epoch));
    }
  }

  #effectiveTargetLongSide(stream: MediaStreamEntry): number {
    const subs = [...stream.subscribers];
    if (subs.length === 0) return stream.maxLongSide;
    const controlSubs = subs.filter((s) => s.mode === "control");
    const resolutionDrivers = controlSubs.length > 0 ? controlSubs : subs;
    return Math.max(...resolutionDrivers.map((s) => s.maxLongSide));
  }

  #reconcileRate(stream: MediaStreamEntry, now: number): void {
    if (!stream.producerStarted || stream.subscribers.size === 0) return;

    // Active driver (recent input) sets bitrate so slow spectators skip cleanly instead of dragging driver down.
    const subs = [...stream.subscribers];
    const drivers = subs.filter((s) => now - s.lastInputAtMs < defaultDrivingWindowMs);
    const active = drivers.length > 0 ? drivers : subs;

    const caps: number[] = [];
    for (const sub of active) {
      const cap = sub.viewer.link.capBps;
      if (cap !== null) caps.push(cap);
    }
    const nextCap = caps.length > 0 ? Math.min(...caps) : MEDIA_MAX_BITRATE_BPS;

    let changed = false;
    const decreasing = nextCap < stream.maxBitrateBps;
    if (
      nextCap !== stream.maxBitrateBps &&
      (decreasing ||
        (now - stream.bitrateAtMs >= 2_000 &&
          Math.abs(nextCap - stream.maxBitrateBps) / Math.max(1, stream.maxBitrateBps) >= 0.15))
    ) {
      stream.maxBitrateBps = nextCap;
      stream.bitrateAtMs = now;
      stream.profileAtMs =
        stream.profileAtMs === null
          ? now + defaultProfileHysteresisMs
          : Math.min(stream.profileAtMs, now + defaultProfileHysteresisMs);
      changed = true;
    }

    if (stream.profileAtMs !== null && now >= stream.profileAtMs) {
      stream.profileAtMs = null;
      // Control viewers govern resolution when present so a watch-only spectator cannot inflate resolution.
      const controlSubs = subs.filter((s) => s.mode === "control");
      const resolutionDrivers = controlSubs.length > 0 ? controlSubs : subs;
      const maxRequested = Math.max(...resolutionDrivers.map((s) => s.maxLongSide));
      const legible = legibleLongSide(
        stream.maxBitrateBps >= MEDIA_MAX_BITRATE_BPS ? null : stream.maxBitrateBps,
        16,
        10,
        640,
        maxRequested,
      );
      const nextLongSide = Math.min(maxRequested, legible);
      if (Math.abs(nextLongSide - stream.maxLongSide) >= 160) {
        stream.maxLongSide = nextLongSide;
        changed = true;
      }
    }

    if (!changed) return;
    const prod = this.#producers.get(stream.producerId);
    if (prod) {
      prod.sink.send(
        encodeRateRecord({
          stream: stream.handle,
          maxBitrateBps: stream.maxBitrateBps,
          maxFps: stream.maxFps,
          maxLongSide: stream.maxLongSide,
        }),
      );
    }
  }

  #pingViewer(viewer: ViewerConnection): void {
    const now = this.#now();
    if (viewer.closed || viewer.ping || now - viewer.pingedAtMs < defaultRoundTripPingMs) return;
    if (viewer.socket.readyState !== viewer.socket.OPEN) return;
    viewer.ping = { payload: `rtt:${Math.round(now)}`, atMs: now };
    viewer.pingedAtMs = now;
    try {
      viewer.socket.ping(viewer.ping.payload);
    } catch {
      viewer.ping = null;
    }
  }

  #sendBinary(socket: WebSocket, bytes: Uint8Array): void {
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount + bytes.byteLength > defaultMaxSocketBufferedBytes) {
      socket.close(mediaCloseCodes.tryAgain, "Media socket buffer exceeded");
      return;
    }
    socket.send(bytes, { binary: true }, (error) => {
      if (error && socket.readyState === socket.OPEN) {
        socket.close(mediaCloseCodes.tryAgain, "Media send failed");
      }
    });
  }

  #ensureTimer(): void {
    if (this.#timer || this.#closed) return;
    this.#timer = setInterval(() => this.sweep(), 100);
    this.#timer.unref();
  }
}

export function targetKeyOf(sessionId: string, surfaceId: string): string {
  return `${sessionId}:${surfaceId}`;
}
