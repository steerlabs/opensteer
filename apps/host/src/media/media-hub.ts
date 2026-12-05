/**
 * Unified zero-copy binary MediaHub on the Host.
 *
 * Manages:
 * - Persistent multiplexed Runner media uplinks (`/internal/v1/media`) and
 *   in-process local producers (`attachLocalProducer`).
 * - Persistent multiplexed Viewer media downlinks (`/v1/media`), one shared
 *   BBR-style `MediaLinkEstimator` per viewer link.
 * - Fan-out of the exact received frame buffer to N viewers: zero payload
 *   copies, zero JSON, zero Zod on the frame hot path.
 * - Join without replay: CONFIG, STATE and the poster, then one coalesced
 *   keyframe request; a viewer's first frame is always a keyframe.
 * - The picture deadline: a stream that owes its viewers a picture for 3.5 s
 *   tells them `failed` / `no-picture` until the next keyframe.
 * - Bounded warm linger after last viewer leaves so returning within 20s gets
 *   a picture without cold-starting capture.
 */

import type { UserId } from "@opensteer/core";
import { OpensteerError } from "@opensteer/core";
import {
  MEDIA_INITIAL_BITRATE_BPS,
  MEDIA_FRAME_HEADER_BYTES,
  MEDIA_MAX_BITRATE_BPS,
  MediaCodec,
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
  type MediaCodecValue,
  type MediaStreamLifecycleState,
  type MediaSubscribeBody,
  type PacedFrame,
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

/**
 * Whether the hub's close of a producer ends it for good: the Home is stopping, the producer's
 * access was revoked, or it was replaced or let go (`tryAgain`: a newer producer for the same
 * device, or `notifyProducerLost`). A close for a record the hub could not read ends only that
 * connection, and the producer opens another.
 */
export function endsMediaProducer(code: number): boolean {
  return (
    code === mediaCloseCodes.hostShutdown ||
    code === mediaCloseCodes.accessEnded ||
    code === mediaCloseCodes.tryAgain
  );
}

const defaultWarmLingerMs = 20_000;
const defaultMaxWarmPerProducer = 4;
/** A picture owed this long is reported to every viewer as `failed` / `no-picture`. */
const pictureDeadlineMs = 3_500;
/**
 * A picture owed this long means the producer is gone: the stream ends retryably and
 * viewers subscribe again onto a fresh producer. Far beyond the TabStream's own retries.
 */
const pictureRestartMs = 15_000;
const defaultProducerGraceMs = 5_000;
const keyRequestCoalesceMs = 300;
/** A viewer socket queueing this much of a stream's bitrate skips to the next keyframe. */
const maxQueuedMs = 250;
/** JPEG keyframes become tab stills at most this often. */
const stillIntervalMs = 1_000;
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
  "no-picture",
  "producer-start-failed",
  "invalid-media-record",
  "epoch-exhausted",
]);

function clampLongSide(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return defaultMaxLongSide;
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

/** An in-process producer's link to the hub, from `attachLocalProducer`. */
export interface MediaProducerLink {
  /** One record from the producer; ignored once a newer producer replaced this one or it left. */
  ingest(record: Uint8Array): void;
  /** The producer is gone: its streams wait out the producer grace for one to attach again. */
  detach(): void;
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
  /** The largest picture this viewer's device decodes. */
  readonly maxLongSide: number;
  /** The long side this viewer shows now. */
  viewLongSide: number;
  lastInputAtMs: number;
  /** A frame reached this viewer, so a poster would replace a better picture. */
  delivered: boolean;
}

interface MediaStreamEntry {
  readonly handle: number;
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
  /** Since when a keyframe is owed to the stream's viewers (start, join, skip, KEYREQ, new epoch). */
  pictureOwedSinceMs: number | null;
  keyRequestedAtMs: number;
  keyRequestDueAtMs: number | null;
  producerGraceUntilMs: number | null;
  producerStarted: boolean;
  warmExpiresAtMs: number | null;
  maxBitrateBps: number;
  maxFps: number;
  maxLongSide: number;
  bitrateAtMs: number;
  profileAtMs: number | null;
  config: Uint8Array | null;
  configEpoch: number;
  poster: Uint8Array | null;
  still: { readonly payload: Uint8Array; readonly width: number; readonly height: number } | null;
  stillAtMs: number;
  readonly subscribers: Set<ViewerSubscription>;
}

export class MediaHub {
  readonly #options: MediaHubOptions;
  readonly #now: () => number;
  readonly #warmLingerMs: number;
  readonly #maxWarmPerProducer: number;
  readonly #producerGraceMs: number;

  readonly #producers = new Map<string, ProducerConnection>();
  readonly #activeAuxStreams = new Map<string, string>();
  readonly #streamsByHandle = new Map<number, MediaStreamEntry>();
  readonly #streamsByTarget = new Map<string, MediaStreamEntry>();
  /** The tabs, by browser session, that show a JavaScript dialog now. */
  readonly #dialogs = new Map<string, Set<string>>();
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

    installWebSocketLiveness(socket);
    const conn = this.#attachProducer(`${claims.runnerId}:${claims.module}`, claims, {
      send: (record) => this.#sendBinary(socket, record),
      close: (code, reason) => {
        if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
          socket.close(code, reason);
        }
      },
    });

    socket.on("message", (raw, binary) => {
      if (this.#producers.get(conn.producerId) !== conn) return;
      if (!binary) {
        socket.close(mediaCloseCodes.protocolViolation, "Binary media frames required");
        return;
      }
      if (this.#options.isUplinkCurrent && !this.#options.isUplinkCurrent(claims)) {
        socket.close(mediaCloseCodes.accessEnded, "Media uplink fence ended");
        return;
      }
      this.#ingest(conn, rawDataBuffer(raw));
    });

    const onEnd = () => this.#detachProducer(conn);
    socket.once("close", onEnd);
    socket.once("error", onEnd);
  }

  /** Attaches an in-process producer: a pool guest's runtime pipe, or a test's. */
  attachLocalProducer(producerId: string, sink: MediaProducerSink): MediaProducerLink {
    if (this.#closed) {
      sink.close(mediaCloseCodes.hostShutdown, "Host stopping");
      return { ingest: () => undefined, detach: () => undefined };
    }
    const conn = this.#attachProducer(producerId, null, sink);
    return {
      ingest: (record) => this.#ingest(conn, record),
      detach: () => this.#detachProducer(conn),
    };
  }

  /**
   * The one producer attach, for uplinks and in-process producers alike: it replaces and closes
   * the previous producer, and restarts the producer's streams with a strictly monotonic
   * generation and a fresh picture deadline, so a producer that went away never freezes viewers.
   */
  #attachProducer(
    producerId: string,
    claims: MediaUplinkTicketClaims | null,
    sink: MediaProducerSink,
  ): ProducerConnection {
    const conn: ProducerConnection = { producerId, sink, claims };
    const previous = this.#producers.get(producerId);
    this.#producers.set(producerId, conn);
    previous?.sink.close(mediaCloseCodes.tryAgain, "Superseded by a newer media producer");

    const attachedNow = this.#now();
    for (const stream of Array.from(this.#streamsByHandle.values())) {
      if (stream.producerId !== producerId || !stream.producerStarted) continue;
      if (stream.subscribers.size === 0) {
        this.#teardownStream(stream, "uplink-reconnected-no-viewers", false);
        continue;
      }
      this.#restartProducerStream(stream, attachedNow);
    }
    return conn;
  }

  #detachProducer(conn: ProducerConnection): void {
    if (this.#producers.get(conn.producerId) !== conn) return;
    this.#producers.delete(conn.producerId);
    this.#enterProducerGrace(conn.producerId, "uplink-closed");
  }

  /**
   * One raw binary record from the current producer `conn`. Hot path for `FRAME`: reads the fixed
   * header, sends the exact buffer to each viewer the pacer admits, replies with a 16-byte ACK.
   */
  #ingest(conn: ProducerConnection, received: Uint8Array): void {
    if (this.#producers.get(conn.producerId) !== conn) return;
    // An exact-size copy, so a kept poster or still never retains a socket's receive slab.
    const raw = new Uint8Array(received.byteLength);
    raw.set(received);
    const producerId = conn.producerId;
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
          this.#handleProducerConfig(stream, raw, now);
          return;
        case MediaRecordType.POSTER:
          this.#handleProducerPoster(stream, raw);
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
    if (stream) this.#setDocument(stream, documentId);
  }

  /** A held still shows the document before, so it never becomes a still of the next. */
  #setDocument(stream: MediaStreamEntry, documentId: string | null): void {
    if (stream.documentId === documentId) return;
    stream.documentId = documentId;
    stream.still = null;
  }

  /** Transitions a tab to asleep: stops capture immediately and sends `STATE asleep` + cached poster. */
  notifyTargetAsleep(sessionId: string, surfaceId: string): void {
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (!stream || stream.state === "asleep") return;
    stream.state = "asleep";
    stream.warmExpiresAtMs = null;
    stream.pictureOwedSinceMs = null;
    stream.keyRequestDueAtMs = null;
    stream.producerGraceUntilMs = null;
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
      if (stream.poster) this.#sendBinary(sub.viewer.socket, stream.poster);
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

  /**
   * A JavaScript dialog opened or closed on a tab. Its geometry waits for the answer, which
   * viewers give on the control socket, so no picture is owed meanwhile: the deadline holds
   * (nothing is reported `failed`, nothing restarts) and starts again in full once it closes.
   */
  notifyTargetDialog(sessionId: string, surfaceId: string, open: boolean): void {
    let surfaces = this.#dialogs.get(sessionId);
    if (open) {
      if (!surfaces) this.#dialogs.set(sessionId, (surfaces = new Set()));
      surfaces.add(surfaceId);
    } else {
      surfaces?.delete(surfaceId);
      if (surfaces?.size === 0) this.#dialogs.delete(sessionId);
    }
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (!stream || stream.state === "asleep") return;
    if (open && stream.state === "failed") {
      stream.state = "starting";
      this.#broadcast(stream, this.#stateRecord(stream));
    }
    if (!open && stream.pictureOwedSinceMs !== null) stream.pictureOwedSinceMs = this.#now();
  }

  #dialogOpen(stream: MediaStreamEntry): boolean {
    return this.#dialogs.get(stream.sessionId)?.has(stream.surfaceId) ?? false;
  }

  /** Ends a single target stream (e.g. tab closed) and notifies subscribed viewers. */
  notifyTargetClosed(sessionId: string, surfaceId: string, reason = "tab-closed"): void {
    this.notifyTargetDialog(sessionId, surfaceId, false);
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (!stream) return;
    this.#teardownStream(stream, reason, true);
  }

  /** Ends all streams belonging to a browser session. */
  notifySessionEnded(sessionId: string, reason = "session-ended"): void {
    this.#dialogs.delete(sessionId);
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
      if (stream.warmExpiresAtMs !== null && now >= stream.warmExpiresAtMs) {
        this.#teardownStream(stream, "warm-expired", true);
        continue;
      }
      if (stream.producerGraceUntilMs !== null && now >= stream.producerGraceUntilMs) {
        this.#teardownStream(stream, "producer-lost", true);
        continue;
      }
      if (
        stream.producerStarted &&
        stream.pictureOwedSinceMs !== null &&
        !this.#dialogOpen(stream)
      ) {
        const owedMs = now - stream.pictureOwedSinceMs;
        if (owedMs >= pictureRestartMs) {
          this.#teardownStream(stream, "no-picture", true);
          continue;
        }
        if (owedMs >= pictureDeadlineMs && stream.state !== "failed") {
          stream.state = "failed";
          this.#broadcast(stream, this.#stateRecord(stream));
        }
      }
      let wantsKeyframe = false;
      for (const sub of Array.from(stream.subscribers)) {
        const congested = this.#congested(sub);
        sub.pacer.sweep(now, congested);
        if (sub.pacer.isStuck(now)) {
          this.#closeStuck(sub, congested);
          continue;
        }
        if (sub.pacer.readyForKey && !congested) wantsKeyframe = true;
      }
      if (wantsKeyframe) this.#requestKeyframe(stream, now);
      if (stream.keyRequestDueAtMs !== null && now >= stream.keyRequestDueAtMs) {
        this.#sendKeyRequest(stream, now);
      }
      if (stream.still && now - stream.stillAtMs >= stillIntervalMs) this.#keepStill(stream, now);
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
      // down the restarted stream or pay a picture the restarted producer owes.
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
    if (header.epoch > stream.epoch) this.#advanceEpoch(stream, header.epoch, now);
    stream.lastSequence = header.sequence;

    if (key) {
      stream.pictureOwedSinceMs = null;
      stream.keyRequestDueAtMs = null;
      if (stream.state !== "live") {
        stream.state = "live";
        this.#broadcast(stream, this.#stateRecord(stream));
      }
      if (header.codec === MediaCodec.JPEG && this.#options.onPoster) {
        stream.still = {
          payload: raw.subarray(MEDIA_FRAME_HEADER_BYTES),
          width: header.width,
          height: header.height,
        };
        if (now - stream.stillAtMs >= stillIntervalMs) this.#keepStill(stream, now);
      }
    }

    const frame: PacedFrame = {
      epoch: header.epoch,
      sequence: header.sequence,
      key,
      bytes: raw.byteLength,
    };
    const longSide = Math.max(header.width, header.height);
    let wantsKeyframe = false;
    for (const sub of stream.subscribers) {
      // A picture larger than this viewer decodes never reaches it; the resized one will.
      if (longSide > sub.maxLongSide) {
        sub.pacer.invalidateToKey();
        continue;
      }
      if (
        stream.config &&
        stream.configEpoch === header.epoch &&
        sub.pacer.lastSentConfigEpoch !== header.epoch
      ) {
        this.#sendBinary(sub.viewer.socket, stream.config);
        sub.pacer.markConfigSent(header.epoch);
      }
      const congested = this.#congested(sub);
      if (sub.pacer.admit(frame, now, congested)) {
        sub.delivered = true;
        this.#sendBinary(sub.viewer.socket, raw);
      } else if (sub.pacer.readyForKey && !congested) {
        wantsKeyframe = true;
      }
    }
    if (wantsKeyframe) this.#requestKeyframe(stream, now);

    // Acknowledge immediately to producer uplink so producer credit advances without waiting for viewers.
    conn.sink.send(encodeAckRecord(stream.handle, header.epoch, header.sequence));
  }

  #handleProducerConfig(stream: MediaStreamEntry, raw: Uint8Array, now: number): void {
    if (!stream.producerStarted || stream.state === "asleep") return;
    const rec = decodeMediaRecord(raw);
    if (rec.type !== MediaRecordType.CONFIG) return;
    const epoch = rec.body.epoch;
    if (epoch < stream.epoch || (stream.minGeneration > 0 && epoch >>> 16 < stream.minGeneration)) {
      return;
    }
    if (epoch > stream.epoch) this.#advanceEpoch(stream, epoch, now);
    stream.codec = rec.body.codec;
    stream.config = raw;
    stream.configEpoch = epoch;
    for (const sub of stream.subscribers) {
      sub.pacer.markConfigSent(epoch);
      this.#sendBinary(sub.viewer.socket, raw);
    }
  }

  /** A new epoch restarts every viewer at its first keyframe, which the producer now owes. */
  #advanceEpoch(stream: MediaStreamEntry, epoch: number, now: number): void {
    stream.epoch = epoch;
    stream.lastSequence = 0;
    stream.pictureOwedSinceMs ??= now;
    for (const sub of stream.subscribers) {
      sub.pacer.onEpochChanged(epoch);
      sub.pacer.invalidateToKey();
    }
  }

  #handleProducerPoster(stream: MediaStreamEntry, raw: Uint8Array): void {
    const poster = readPosterRecord(raw);
    stream.poster = raw;
    this.#options.onPoster?.({
      sessionId: stream.sessionId,
      surfaceId: stream.surfaceId,
      documentId: stream.documentId,
      payload: poster.payload,
      width: poster.header.width,
      height: poster.header.height,
    });
    for (const sub of stream.subscribers) {
      if (!sub.delivered) this.#sendBinary(sub.viewer.socket, raw);
    }
  }

  /** Hands the newest JPEG keyframe to tab stills, at most once per `stillIntervalMs`. */
  #keepStill(stream: MediaStreamEntry, now: number): void {
    const still = stream.still;
    if (!still) return;
    stream.still = null;
    stream.stillAtMs = now;
    this.#options.onPoster?.({
      sessionId: stream.sessionId,
      surfaceId: stream.surfaceId,
      documentId: stream.documentId,
      ...still,
    });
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
          if (sub.pacer.onAck(ack.epoch, ack.sequence, now)) {
            if (sub.pacer.outstandingCount === 0) this.#pingViewer(viewer);
            if (sub.pacer.readyForKey && !this.#congested(sub)) {
              this.#requestKeyframe(sub.stream, now);
            }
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
          if (result.accepted) this.#requestKeyframe(sub.stream, now);
          return;
        }
        case MediaRecordType.RATE: {
          const rate = readRateRecord(raw);
          const sub = viewer.subscriptions.get(rate.stream);
          if (!sub) return;
          if (rate.maxLongSide > 0) {
            const clamped = clampLongSide(rate.maxLongSide);
            if (clamped !== sub.viewLongSide) {
              sub.viewLongSide = clamped;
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

  async #handleSubscribe(viewer: ViewerConnection, body: MediaSubscribeBody): Promise<void> {
    const target = body.target;
    if (target.kind !== "browser") {
      this.#sendBinary(
        viewer.socket,
        encodeControlRecord({
          type: MediaRecordType.CLOSE,
          stream: 0,
          body: {
            requestId: body.requestId,
            reason: "unsupported",
            code: mediaCloseCodes.tryAgain,
            tryAgain: true,
          },
        }),
      );
      return;
    }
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
        sessionId: target.sessionId,
        surfaceId: target.surfaceId,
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
    let stream = this.#streamsByTarget.get(auth.targetKey);
    if (!stream) {
      const handle = this.#nextHandle++;
      stream = {
        handle,
        targetKey: auth.targetKey,
        sessionId: target.sessionId,
        surfaceId: target.surfaceId,
        producerId: auth.producerId,
        documentId: auth.documentId ?? null,
        // The producer's OPEN, CONFIG and frames say what it encodes.
        codec: undefined,
        state: auth.state === "asleep" ? "asleep" : "starting",
        epoch: 0,
        minGeneration: 0,
        lastSequence: 0,
        pictureOwedSinceMs: null,
        keyRequestedAtMs: -Infinity,
        keyRequestDueAtMs: null,
        producerGraceUntilMs: null,
        producerStarted: false,
        warmExpiresAtMs: null,
        maxBitrateBps: MEDIA_INITIAL_BITRATE_BPS,
        maxFps: defaultMaxFps,
        maxLongSide: defaultMaxLongSide,
        bitrateAtMs: -Infinity,
        profileAtMs: null,
        config: null,
        configEpoch: 0,
        poster: null,
        still: null,
        stillAtMs: -Infinity,
        subscribers: new Set(),
      };
      this.#streamsByHandle.set(handle, stream);
      this.#streamsByTarget.set(auth.targetKey, stream);
      this.#ensureTimer();
    } else {
      // Cancel warm linger immediately on rejoin!
      stream.warmExpiresAtMs = null;
      if (auth.documentId !== undefined) this.#setDocument(stream, auth.documentId);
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
      maxLongSide: clampLongSide(body.maxLongSide),
      viewLongSide: clampLongSide(body.viewLongSide),
      lastInputAtMs: -Infinity,
      delivered: false,
    };
    viewer.subscriptions.set(stream.handle, sub);
    stream.subscribers.add(sub);

    // OPEN always comes first, so everything after it belongs to this subscription.
    this.#sendBinary(
      viewer.socket,
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: stream.handle,
        body: {
          sessionId: stream.sessionId,
          surfaceId: stream.surfaceId,
          requestId: body.requestId,
          ...(stream.codec !== undefined ? { codec: stream.codec } : {}),
        },
      }),
    );

    // Sleeping tab: STATE asleep + poster, and the tab is never woken.
    // Trust fresh `auth.state` when the broker says the tab is awake so a stale
    // `stream.state === "asleep"` never traps a viewer after a missed wake notice.
    if (auth.state === "asleep" && !stream.producerStarted) {
      stream.state = "asleep";
      this.#sendBinary(viewer.socket, this.#stateRecord(stream));
      if (stream.poster) this.#sendBinary(viewer.socket, stream.poster);
      return;
    }
    if (stream.state === "asleep") stream.state = "starting";

    if (stream.config) {
      this.#sendBinary(viewer.socket, stream.config);
      sub.pacer.markConfigSent(stream.configEpoch);
    }
    this.#sendBinary(viewer.socket, this.#stateRecord(stream));
    if (stream.poster) this.#sendBinary(viewer.socket, stream.poster);

    if (stream.producerStarted) {
      if (this.#targetLongSide(stream) !== stream.maxLongSide) stream.profileAtMs = now;
      this.#reconcileRate(stream, now);
      this.#requestKeyframe(stream, now);
      return;
    }
    stream.producerStarted = true;
    stream.pictureOwedSinceMs = now;
    stream.maxLongSide = this.#targetLongSide(stream);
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
      if (stream.producerStarted && this.#targetLongSide(stream) !== stream.maxLongSide) {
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
    stream.pictureOwedSinceMs = null;
    stream.keyRequestDueAtMs = null;
    // Nobody is owed a picture now: a viewer that returns is owed one afresh, with its own
    // deadline, and never told `failed` for the one before.
    if (stream.state === "failed") stream.state = "starting";
    const warm = Array.from(this.#streamsByHandle.values())
      .filter((s) => s.producerId === stream.producerId && s.warmExpiresAtMs !== null)
      .sort((a, b) => a.warmExpiresAtMs! - b.warmExpiresAtMs!);
    for (const evicted of warm.slice(0, Math.max(0, warm.length - this.#maxWarmPerProducer))) {
      this.#teardownStream(evicted, "warm-capacity", true);
    }
  }

  /** A viewer that made no delivery progress for `stuckMs` is closed; it reconnects. */
  #closeStuck(sub: ViewerSubscription, congested: boolean): void {
    if (congested) {
      // Nothing more gets through this socket, a CLOSE record included.
      sub.viewer.socket.terminate();
      return;
    }
    this.#sendBinary(
      sub.viewer.socket,
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: sub.stream.handle,
        body: { reason: "slow-viewer", code: mediaCloseCodes.tryAgain, tryAgain: true },
      }),
    );
    this.#removeSubscription(sub);
  }

  #restartProducerStream(stream: MediaStreamEntry, now: number): void {
    const nextGen = Math.max(stream.minGeneration + 1, (stream.epoch >>> 16) + 1, 2);
    if (nextGen > 0xffff) {
      this.#teardownStream(stream, "epoch-exhausted", true);
      return;
    }
    stream.minGeneration = nextGen;
    stream.state = "starting";
    stream.lastSequence = 0;
    stream.warmExpiresAtMs = null;
    stream.producerGraceUntilMs = null;
    stream.pictureOwedSinceMs = now;
    stream.keyRequestDueAtMs = null;
    stream.producerStarted = true;
    for (const sub of stream.subscribers) sub.pacer.invalidateToKey();
    this.#broadcast(stream, this.#stateRecord(stream));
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
      this.#broadcast(
        stream,
        encodeControlRecord({
          type: MediaRecordType.STATE,
          stream: stream.handle,
          body: { state: "starting", epoch: stream.epoch, reason },
        }),
      );
    }
  }

  #startProducer(targetStream: MediaStreamEntry): void {
    // Nothing would carry pictures from a producer with no media link: it starts when one
    // attaches, and the picture deadline runs meanwhile.
    if (!this.#producers.has(targetStream.producerId)) return;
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

  /**
   * One keyframe answers everyone waiting: while one is owed nothing more is asked
   * (the producer's TabStream owns its retries), and requests are spaced by
   * `keyRequestCoalesceMs` so joins in a burst cost the encoder one IDR.
   */
  #requestKeyframe(stream: MediaStreamEntry, now: number): void {
    if (
      !stream.producerStarted ||
      stream.state === "asleep" ||
      stream.pictureOwedSinceMs !== null
    ) {
      return;
    }
    stream.pictureOwedSinceMs = now;
    const earliest = stream.keyRequestedAtMs + keyRequestCoalesceMs;
    if (now < earliest) stream.keyRequestDueAtMs = earliest;
    else this.#sendKeyRequest(stream, now);
  }

  #sendKeyRequest(stream: MediaStreamEntry, now: number): void {
    stream.keyRequestedAtMs = now;
    stream.keyRequestDueAtMs = null;
    this.#producers
      .get(stream.producerId)
      ?.sink.send(encodeKeyReqRecord(stream.handle, stream.epoch));
  }

  #stateRecord(stream: MediaStreamEntry): Uint8Array {
    return encodeControlRecord({
      type: MediaRecordType.STATE,
      stream: stream.handle,
      body: {
        state: stream.state,
        epoch: stream.epoch,
        ...(stream.state === "failed" ? { reason: "no-picture" } : {}),
      },
    });
  }

  #broadcast(stream: MediaStreamEntry, record: Uint8Array): void {
    for (const sub of stream.subscribers) this.#sendBinary(sub.viewer.socket, record);
  }

  /** The viewer's socket already queues about `maxQueuedMs` of this stream. */
  #congested(sub: ViewerSubscription): boolean {
    return sub.viewer.socket.bufferedAmount > (sub.stream.maxBitrateBps / 8_000) * maxQueuedMs;
  }

  /**
   * Never above the smallest picture any viewer decodes; within that, as large as the
   * largest view among those driving (control viewers when present) and legible at the
   * current bitrate.
   */
  #targetLongSide(stream: MediaStreamEntry): number {
    const subs = [...stream.subscribers];
    if (subs.length === 0) return stream.maxLongSide;
    const controlSubs = subs.filter((s) => s.mode === "control");
    const drivers = controlSubs.length > 0 ? controlSubs : subs;
    const view = Math.max(...drivers.map((s) => s.viewLongSide));
    const legible = legibleLongSide(
      stream.maxBitrateBps >= MEDIA_MAX_BITRATE_BPS ? null : stream.maxBitrateBps,
      16,
      10,
      640,
      view,
    );
    return Math.min(this.#decodableLongSide(stream), view, legible);
  }

  #decodableLongSide(stream: MediaStreamEntry): number {
    let smallest = defaultHardMaxLongSide;
    for (const sub of stream.subscribers) smallest = Math.min(smallest, sub.maxLongSide);
    return smallest;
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
      const next = this.#targetLongSide(stream);
      // Hysteresis spares small jitter, never a picture a viewer cannot decode.
      if (
        stream.maxLongSide > this.#decodableLongSide(stream) ||
        Math.abs(next - stream.maxLongSide) >= 160
      ) {
        stream.maxLongSide = next;
        changed = true;
      }
    }

    if (!changed) return;
    this.#producers.get(stream.producerId)?.sink.send(
      encodeRateRecord({
        stream: stream.handle,
        maxBitrateBps: stream.maxBitrateBps,
        maxFps: stream.maxFps,
        maxLongSide: stream.maxLongSide,
      }),
    );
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
