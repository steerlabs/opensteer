/**
 * Unified zero-copy binary MediaHub on the Host.
 *
 * Manages:
 * - Persistent multiplexed Runner media uplinks (`/internal/v1/media`) and
 *   in-process local producers (`attachLocalProducer`).
 * - Persistent multiplexed Viewer media downlinks (`/v1/media`), one shared
 *   BBR-style `MediaLinkEstimator` per viewer link.
 * - Fan-out of one frame buffer to N viewers: no per-viewer payload
 *   copies, zero JSON, zero Zod on the frame hot path.
 * - Join without replay: STATE and the poster, then one coalesced keyframe
 *   request. Browser CONFIG travels with the first admitted picture of its epoch.
 * - The picture deadline: a stream that owes its viewers a picture for 3.5 s
 *   tells them `failed` / `no-picture` until the next keyframe.
 * - A brief low-cadence linger lets viewers switch back without a cold start.
 */

import type { UserId } from "@opensteer/core";
import { OpensteerError } from "@opensteer/core";
import {
  MEDIA_BROWSER_WARM_FPS,
  MEDIA_INITIAL_BITRATE_BPS,
  MEDIA_FRAME_HEADER_BYTES,
  MEDIA_MAX_BITRATE_BPS,
  MEDIA_MAX_FRAME_PAYLOAD_BYTES,
  MEDIA_UNPROVEN_CEILING_BPS,
  MediaCodec,
  MediaLinkEstimator,
  MediaRecordType,
  MediaWireVersionError,
  ViewerStreamPacer,
  decodeMediaRecord,
  defaultViewerPacingLimits,
  encodeAckRecord,
  encodeControlRecord,
  writeFrameHeaderInto,
  encodeKeyReqRecord,
  encodeRateRecord,
  isKeyFrame,
  legibleLongSide,
  motionFirstLongSide,
  normalizeH264ZeroReorder,
  peekMediaRecord,
  readAckRecord,
  readFrameHeader,
  readKeyReqRecord,
  readPosterRecord,
  readRateRecord,
  type MediaCodecValue,
  type MediaStateBody,
  type MediaStreamLifecycleState,
  type MediaSubscribeBody,
  type MediaSubscribeTarget,
  type PacedFrame,
} from "@opensteer/media";
import type { MediaUplinkTicketClaims } from "@opensteer/protocol/browser-relay";
import { displayMaxMaxLongSide, displayMinMaxLongSide } from "@opensteer/protocol/display-stream";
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

const defaultWarmLingerMs = 15_000;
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
const defaultRoundTripPingMs = 2_000;
const defaultProfileHysteresisMs = 150;
const bitrateUpscaleHysteresisMs = 500;
const resolutionDownscaleMs = 3_000;
const motionDownscaleMs = 800;
const resolutionUpscaleHoldMs = 1_000;
const resolutionUpscaleHeadroom = 1.15;
const minProfileStep = 160;
const smallUpscaleHoldMs = 1_500;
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
  "capacity",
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
      readonly producerId: string | null;
      readonly state: "live" | "asleep" | "starting";
      readonly documentId?: string | null;
      readonly reason?: string;
      readonly warmPolicy?: "provider";
      readonly firstPictureTimeoutMs?: number;
      readonly onAttached?: (attachment: MediaSubscriptionAttachment) => void;
      readonly canWake?: () => boolean;
      /** Releases the resources acquired for this subscription. */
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

export interface MediaSubscriptionAttachment {
  readonly stream: number;
  close(reason: string, code: number): void;
}

export interface MediaStreamIdentity {
  readonly stream: number;
  readonly targetKey: string;
  readonly target: MediaSubscribeTarget;
}

export interface MediaStartProducerRequest extends MediaStreamIdentity {
  readonly producerId: string;
  readonly maxLongSide: number;
  readonly maxBitrateBps: number;
  readonly maxFps: number;
  readonly minGeneration?: number;
}

export interface MediaStopProducerRequest extends MediaStreamIdentity {
  readonly producerId: string;
}

export interface MediaViewerRequest extends MediaViewerIdentity {
  readonly target: MediaSubscribeTarget;
  readonly mode: "control" | "watch";
  readonly reauthorize?: boolean;
  /**
   * A display alias's periodic re-check while its stream has a producer: the stream's target.
   * The provider re-checks authority and that this exact target is still current, never
   * resolving it again.
   */
  readonly currentTargetKey?: string;
}

export interface MediaStreamPoster extends MediaStreamIdentity {
  readonly documentId: string | null;
  readonly payload: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface MediaHubOptions {
  readonly authorizeViewer: (input: MediaViewerRequest) => Promise<MediaViewerAuthorization>;
  readonly startProducer: (request: MediaStartProducerRequest) => Promise<void>;
  readonly stopProducer: (request: MediaStopProducerRequest) => Promise<void>;
  readonly verifyUplinkTicket?: (ticket: string) => MediaUplinkTicketClaims;
  readonly isUplinkCurrent?: (claims: MediaUplinkTicketClaims) => boolean;
  readonly onPoster?: (input: MediaStreamPoster) => void;
  readonly onProducerState?: (stream: MediaStreamIdentity, state: MediaStateBody) => void;
  readonly onProducerFailure?: (
    stream: MediaStreamIdentity,
    reason: string,
    terminalState?: true,
  ) => void;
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
  readonly pendingRequests: Map<string, MediaSubscribeBody>;
  readonly aliases: Map<string, ViewerAlias>;
  /** Excess bytes of one in-flight key per stream on this shared socket. */
  readonly writingKeys: Map<number, number>;
  waitingForDrain: boolean;
  ping: { readonly payload: string; readonly atMs: number } | null;
  pingedAtMs: number;
  closed: boolean;
}

interface ViewerAlias {
  readonly sub: ViewerSubscription;
  readonly request: MediaSubscribeBody;
  readonly onDetached?: (() => void) | undefined;
  readonly canWake: (() => boolean) | undefined;
  reauthorizing: boolean;
}

interface ViewerSubscription {
  readonly viewer: ViewerConnection;
  readonly stream: MediaStreamEntry;
  readonly aliases: Set<ViewerAlias>;
  readonly pacer: ViewerStreamPacer;
  /** The largest picture this viewer's device decodes. */
  maxLongSide: number;
  /** The long side this viewer shows now. */
  viewLongSide: number;
  /** A frame reached this viewer, so a poster would replace a better picture. */
  delivered: boolean;
}

function hasControlAlias(sub: ViewerSubscription): boolean {
  for (const { request } of sub.aliases) {
    if (request.mode === "control") return true;
  }
  return false;
}

// Rank control viewers above watch-only previews so a former driver's small
// watcher never downgrades an active controller. Within each class, prefer the
// active login (falling back to user-level matching when no login ID is known).
function driverPriority(sub: ViewerSubscription): number {
  const driver = sub.stream.lastDriver;
  const { userId, authSessionId } = sub.viewer.identity;
  const matches =
    driver?.userId === userId &&
    (driver.authSessionId === undefined || driver.authSessionId === authSessionId);
  return (hasControlAlias(sub) ? 2 : 0) + (matches ? 1 : 0);
}

type KeyRequestReason =
  "join" | "viewer-keyreq" | "pacer-ready" | "resubscribe" | "retarget" | "late-config";
type RateReason =
  "warm" | "resume" | "driver" | "lan-promotion" | "decode-limit" | "view" | "bandwidth";

type StreamEvent = { readonly atMs: number; readonly epoch: number } & (
  | {
      readonly type: "epoch";
      readonly previousEpoch: number;
      readonly width: number;
      readonly height: number;
    }
  | { readonly type: "KEYREQ"; readonly reason: KeyRequestReason }
  | {
      readonly type: "RATE";
      readonly reason: RateReason;
      readonly previousBitrateBps: number;
      readonly previousLongSide: number;
      readonly previousFps: number;
      readonly maxBitrateBps: number;
      readonly maxLongSide: number;
      readonly maxFps: number;
    }
);

const diagnosticWindowMs = 5_000;
const diagnosticEventLimit = 64;

/** Only structural transitions enter the history. Never retain frame buffers or identities. */
class StreamDiagnostics {
  readonly #events: StreamEvent[] = [];
  readonly #epochs: number[] = [];
  readonly #skips: number[] = [];
  #lastBurstAtMs = -Infinity;
  readonly denied = {
    "waiting-for-key": 0,
    congested: 0,
    "credit-exhausted": 0,
    "exceeds-max-long-side": 0,
  };
  idrCount = 0;
  idrBytes = 0;
  idrPixels = 0;
  pacerSkipped = false;
  pacerSkipCycles = 0;

  record(event: StreamEvent): void {
    if (this.#events.length === diagnosticEventLimit) this.#events.shift();
    this.#events.push(event);
  }

  /** Keep only enough timestamps to detect a burst in a sliding window. */
  burst(kind: "epochs" | "pacer-skips", now: number): boolean {
    const times = kind === "epochs" ? this.#epochs : this.#skips;
    const threshold = kind === "epochs" ? 3 : 4;
    if (times.length === threshold) times.shift();
    times.push(now);
    if (
      times.length < threshold ||
      now - times[0]! > diagnosticWindowMs ||
      now - this.#lastBurstAtMs < diagnosticWindowMs
    )
      return false;
    this.#lastBurstAtMs = now;
    return true;
  }

  snapshot() {
    return {
      events: this.#events.map((event) => ({ ...event })) as readonly StreamEvent[],
      denied: { ...this.denied } as Readonly<typeof this.denied>,
      idrCount: this.idrCount,
      idrBytes: this.idrBytes,
      idrBytesPerPixel: this.idrPixels ? this.idrBytes / this.idrPixels : 0,
      pacerSkipCycles: this.pacerSkipCycles,
    } as const;
  }
}

interface MediaStreamEntry {
  readonly handle: number;
  readonly targetKey: string;
  readonly target: MediaSubscribeTarget;
  readonly producerId: string | null;
  readonly warmPolicy: "provider" | undefined;
  reason: string | undefined;
  withheldThrough: number;
  documentId: string | null;
  /** Last epoch with a frame for this document. Navigation can keep the same encoder. */
  documentFrameEpoch: number | null;
  codec: MediaCodecValue | undefined;
  state: MediaStreamLifecycleState;
  epoch: number;
  /** Highest epoch broadcast in any STATE record, including before the first frame/config. */
  publishedEpoch: number;
  minGeneration: number;
  lastSequence: number;
  /** Since when a keyframe is owed to the stream's viewers (start, join, skip, KEYREQ, new epoch). */
  pictureOwedSinceMs: number | null;
  /** Provider-supplied deadline for initial startup before falling back to Hub picture timers. */
  firstPictureDeadlineMs: number | null;
  keyRequestedAtMs: number;
  pendingKeyRequest: {
    readonly dueAtMs: number;
    readonly reason: KeyRequestReason;
  } | null;
  readonly diagnostics: StreamDiagnostics;
  producerGraceUntilMs: number | null;
  producerStarted: boolean;
  warmExpiresAtMs: number | null;
  maxBitrateBps: number;
  maxFps: number;
  maxLongSide: number;
  bitrateAtMs: number;
  profileAtMs: number | null;
  rateAtMs: number;
  rateDownscale: { readonly sinceMs: number; longSide: number } | null;
  lastRateDownscaleAtMs: number;
  smallUpscale: { readonly longSide: number; readonly sinceMs: number } | null;
  lastDriver: { readonly userId: UserId; readonly authSessionId?: string } | null;
  hasCaptureAspect: boolean;
  viewportLongSide: number;
  captureAspectWidth: number;
  captureAspectHeight: number;
  config: Uint8Array | null;
  configEpoch: number;
  poster: Uint8Array | null;
  readonly subscribers: Set<ViewerSubscription>;
}

function copyExact(bytes: Uint8Array): Uint8Array {
  const exact = new Uint8Array(bytes.byteLength);
  exact.set(bytes);
  return exact;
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
  #timer: NodeJS.Timeout | null = null;
  #timerAt = Infinity;
  #sweeping = false;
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

  /** Detached, chronological snapshot of a browser stream's recent transitions. */
  streamDiagnostics(sessionId: string, surfaceId: string) {
    return (
      this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId))?.diagnostics.snapshot() ?? null
    );
  }

  #logDiagnostics(
    stream: MediaStreamEntry,
    trigger: "epochs" | "pacer-skips" | "teardown",
    reason?: string,
  ): void {
    this.#options.onLog?.("media.stream.diagnostics", {
      stream: stream.handle,
      kind: stream.target.kind,
      trigger,
      ...(reason === undefined ? {} : { reason }),
      ...stream.diagnostics.snapshot(),
    });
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

  /** Attaches an in-process media producer. */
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
        this.#teardownStream(
          stream,
          "uplink-reconnected-no-viewers",
          stream.target.kind === "display",
        );
        continue;
      }
      if (stream.target.kind === "display") {
        if (stream.producerGraceUntilMs !== null) this.#startProducer(stream);
        else this.#teardownStream(stream, "producer-lost", true);
      } else {
        this.#restartProducerStream(stream, attachedNow);
      }
    }
    this.#armSweep();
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
    const producerId = conn.producerId;
    let peek: ReturnType<typeof peekMediaRecord>;
    try {
      peek = peekMediaRecord(received);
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
          this.#handleProducerFrame(conn, stream, received, now);
          return;
        case MediaRecordType.CONFIG:
          this.#handleProducerConfig(stream, received, now);
          return;
        case MediaRecordType.STATE:
          this.#handleProducerState(stream, received, now);
          return;
        case MediaRecordType.POSTER:
          this.#handleProducerPoster(stream, received);
          return;
        case MediaRecordType.OPEN: {
          const rec = decodeMediaRecord(received);
          if (rec.type === MediaRecordType.OPEN && rec.body.codec !== undefined) {
            stream.codec = rec.body.codec;
          }
          return;
        }
        case MediaRecordType.CLOSE: {
          const rec = decodeMediaRecord(received);
          const reason =
            rec.type === MediaRecordType.CLOSE
              ? (rec.body.reason ?? "producer-closed")
              : "producer-closed";
          if (
            stream.target.kind === "display" &&
            rec.type === MediaRecordType.CLOSE &&
            rec.body.reason
          )
            this.#options.onProducerFailure?.(this.#streamIdentity(stream), rec.body.reason);
          this.#teardownStream(stream, reason, stream.target.kind === "display");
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
    } finally {
      this.#armSweep();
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
      pendingRequests: new Map(),
      aliases: new Map(),
      writingKeys: new Map(),
      waitingForDrain: false,
      ping: null,
      pingedAtMs: -Infinity,
      closed: false,
    };
    this.#viewers.add(viewer);
    this.#viewersBySocket.set(socket, viewer);

    socket.on("pong", (data: Buffer) => {
      if (viewer.ping && viewer.ping.payload === data.toString()) {
        const now = this.#now();
        viewer.link.roundTrip(now - viewer.ping.atMs, now);
        viewer.ping = null;
        for (const sub of viewer.subscriptions.values()) {
          this.#reconcileRate(sub.stream, now);
        }
        this.#armSweep();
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
      this.#armSweep();
    });

    const cleanup = () => {
      if (viewer.closed) return;
      viewer.closed = true;
      this.#viewers.delete(viewer);
      this.#viewersBySocket.delete(socket);
      for (const alias of viewer.aliases.values()) this.#removeAlias(alias);
      viewer.pendingRequests.clear();
    };
    socket.once("close", cleanup);
    socket.once("error", cleanup);
  }

  /** Input and media arrive on separate sockets belonging to the same login. */
  markViewerInput(
    userId: UserId,
    sessionId: string,
    surfaceId: string,
    authSessionId?: string,
  ): void {
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (!stream) return;
    const driver = stream.lastDriver;
    if (driver?.userId === userId && driver.authSessionId === authSessionId) return;
    stream.lastDriver = authSessionId === undefined ? { userId } : { userId, authSessionId };
    this.#reconcileRate(stream, this.#now(), "driver");
    this.#armSweep();
  }

  /** Discard the previous page's poster before another viewer can join. */
  setTargetDocument(sessionId: string, surfaceId: string, documentId: string | null): void {
    const key = targetKeyOf(sessionId, surfaceId);
    const stream = this.#streamsByTarget.get(key);
    if (stream) this.#setDocument(stream, documentId);
  }

  /** A held still shows the document before, so it never becomes a still of the next. */
  #setDocument(stream: MediaStreamEntry, documentId: string | null): void {
    if (stream.documentId === documentId) return;
    stream.documentId = documentId;
    stream.documentFrameEpoch = null;
    stream.poster = null;
  }

  /** Transitions a tab to asleep: stops capture immediately and sends `STATE asleep` + cached poster. */
  notifyTargetAsleep(sessionId: string, surfaceId: string): void {
    const stream = this.#streamsByTarget.get(targetKeyOf(sessionId, surfaceId));
    if (!stream || stream.state === "asleep") return;
    // An empty warm stream has nobody to notify. Clearing its expiry would keep it forever.
    if (!stream.subscribers.size) return this.#teardownStream(stream, "no-viewers", true);
    stream.state = "asleep";
    stream.rateDownscale = null;
    stream.warmExpiresAtMs = null;
    stream.pictureOwedSinceMs = null;
    this.#cancelKeyRequest(stream);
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
      sub.pacer.resetInFlight();
      this.#sendBinary(sub.viewer.socket, stateRecord);
      if (stream.poster) this.#sendBinary(sub.viewer.socket, stream.poster);
    }
    this.#armSweep();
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
    this.#armSweep();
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
    this.#armSweep();
  }

  #dialogOpen(stream: MediaStreamEntry): boolean {
    const { target } = stream;
    return target.kind === "browser"
      ? (this.#dialogs.get(target.sessionId)?.has(target.surfaceId) ?? false)
      : false;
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
      if (stream.target.kind === "browser" && stream.target.sessionId === sessionId) {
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
          this.#teardownStream(
            stream,
            "revoked",
            stream.target.kind === "display",
            mediaCloseCodes.accessEnded,
          );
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

  /** Re-validates every active subscription on a person's authenticated media link. */
  async reauthorizeViewer(socket: WebSocket): Promise<void> {
    const viewer = this.#viewersBySocket.get(socket);
    if (!viewer || viewer.closed) return;
    const aliases = Array.from(viewer.aliases.values());
    for (const alias of aliases) await this.#reauthorize(alias);
  }

  /** Retry sleeping native aliases whose session may now hold their window. */
  reauthorizeDisplays(): void {
    for (const viewer of this.#viewers) {
      for (const alias of viewer.aliases.values()) {
        if (alias.sub.stream.producerId === null && (alias.canWake?.() ?? true))
          void this.#reauthorize(alias);
      }
    }
  }

  /** Removes a provider-managed capture, publishing its failure if the uplink hasn't. */
  retireStream(handle: number, reason: string, { failed = false } = {}): void {
    const stream = this.#streamsByHandle.get(handle);
    if (!stream) return;
    if (failed && (stream.state !== "failed" || stream.reason !== reason)) {
      stream.reason = reason;
      this.#publishState(stream, "failed");
    }
    this.#teardownStream(stream, reason, true);
  }

  async #reauthorize(alias: ViewerAlias): Promise<void> {
    const {
      sub: { viewer, stream },
      request,
    } = alias;
    if (alias.reauthorizing || viewer.closed) return;
    alias.reauthorizing = true;
    let auth: MediaViewerAuthorization;
    try {
      auth = await this.#options.authorizeViewer({
        ...viewer.identity,
        target: request.target,
        mode: request.mode,
        reauthorize: true,
        ...(request.target.kind === "display" && stream.producerId !== null
          ? { currentTargetKey: stream.targetKey }
          : {}),
      });
    } catch {
      if (request.target.kind === "browser") return;
      auth = { allowed: false, code: mediaCloseCodes.accessEnded, reason: "Display not found" };
    } finally {
      alias.reauthorizing = false;
    }
    if (
      viewer.closed ||
      viewer.socket.readyState !== viewer.socket.OPEN ||
      viewer.aliases.get(request.requestId) !== alias
    ) {
      if (auth.allowed) auth.onDetached?.();
      return;
    }
    if (!auth.allowed) {
      if (auth.code !== mediaCloseCodes.tryAgain || request.target.kind === "display") {
        this.#closeAlias(alias, auth.reason, auth.code);
      }
      return;
    }
    if (request.target.kind === "display" && auth.targetKey !== stream.targetKey) {
      if (stream.producerId === null) {
        this.#removeAlias(alias);
        this.#join(viewer, request, auth, true);
        this.#armSweep();
        return;
      }
      this.#closeAlias(alias, "window-not-current", mediaCloseCodes.tryAgain);
    }
    auth.onDetached?.();
  }

  /** Deadline sweep (also directly callable in fake-clock tests). */
  sweep(): void {
    this.#sweeping = true;
    try {
      this.#sweepDue();
    } finally {
      this.#sweeping = false;
      this.#armSweep(true);
    }
  }

  #sweepDue(): void {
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
      if (stream.subscribers.size === 0) continue;
      if (
        stream.producerStarted &&
        stream.pictureOwedSinceMs !== null &&
        !this.#dialogOpen(stream)
      ) {
        if (stream.firstPictureDeadlineMs !== null) {
          if (now >= stream.firstPictureDeadlineMs) {
            if (stream.target.kind === "display")
              this.#options.onProducerFailure?.(this.#streamIdentity(stream), "capture-timeout");
            this.#teardownStream(
              stream,
              stream.target.kind === "display" ? "capture-timeout" : "no-picture",
              true,
            );
            continue;
          }
        } else {
          const owedMs = now - stream.pictureOwedSinceMs;
          if (owedMs >= pictureRestartMs) {
            if (stream.target.kind === "display")
              this.#options.onProducerFailure?.(this.#streamIdentity(stream), "capture-timeout");
            this.#teardownStream(stream, "no-picture", true);
            continue;
          }
          if (owedMs >= pictureDeadlineMs && stream.state !== "failed") {
            this.#publishState(stream, "failed");
          }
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
      if (wantsKeyframe) this.#requestKeyframe(stream, now, "pacer-ready");
      if (stream.pendingKeyRequest && now >= stream.pendingKeyRequest.dueAtMs) {
        this.#sendKeyRequest(stream, now, stream.pendingKeyRequest.reason);
      }
      this.#reconcileRate(stream, now);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    for (const stream of Array.from(this.#streamsByHandle.values())) {
      this.#teardownStream(stream, "host-shutdown", stream.target.kind === "display");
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
    const native = stream.target.kind === "display";
    const nativeStale =
      native &&
      (stream.config === null ||
        header.epoch !== stream.configEpoch ||
        (stream.state !== "live" && !isKeyFrame(header)));
    const staleGeneration = stream.minGeneration > 0 && header.epoch >>> 16 < stream.minGeneration;
    if (
      nativeStale ||
      header.epoch <= stream.withheldThrough ||
      staleGeneration ||
      header.epoch < Math.max(stream.epoch, stream.publishedEpoch)
    ) {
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
    const diagnostics = stream.diagnostics;
    stream.codec = header.codec;
    stream.producerGraceUntilMs = null;
    if (header.epoch > stream.epoch)
      this.#advanceEpoch(stream, header.epoch, now, header.width, header.height);
    stream.lastSequence = header.sequence;
    stream.documentFrameEpoch = header.epoch;

    if (key) {
      if (header.codec === MediaCodec.H264_ANNEX_B) {
        const payload = raw.subarray(MEDIA_FRAME_HEADER_BYTES);
        normalizeH264ZeroReorder(payload, (payloadLength) => {
          if (payloadLength > MEDIA_MAX_FRAME_PAYLOAD_BYTES) return null;
          raw = new Uint8Array(MEDIA_FRAME_HEADER_BYTES + payloadLength);
          writeFrameHeaderInto(raw, { ...header, payloadLength });
          return raw.subarray(MEDIA_FRAME_HEADER_BYTES);
        });
        diagnostics.idrCount++;
        diagnostics.idrBytes += raw.byteLength - MEDIA_FRAME_HEADER_BYTES;
        diagnostics.idrPixels += header.width * header.height;
        // Count one recovery attempt per encoder picture, even when several viewers skipped.
        if (diagnostics.pacerSkipped) {
          diagnostics.pacerSkipped = false;
          diagnostics.pacerSkipCycles++;
          if (diagnostics.burst("pacer-skips", now)) this.#logDiagnostics(stream, "pacer-skips");
        }
      }
      stream.pictureOwedSinceMs = null;
      stream.firstPictureDeadlineMs = null;
      this.#cancelKeyRequest(stream);
      if (stream.state !== "live") {
        stream.reason = undefined;
        this.#publishState(stream, "live");
        stream.rateAtMs = now;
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
        diagnostics.denied["exceeds-max-long-side"]++;
        sub.pacer.invalidateToKey();
        continue;
      }
      const congested = this.#congested(sub);
      const waiting = sub.pacer.waitingForKey;
      const prevCap = sub.viewer.link.capBps;
      if (sub.pacer.admit(frame, now, congested)) {
        if (
          stream.config &&
          stream.configEpoch === header.epoch &&
          sub.pacer.lastSentConfigEpoch !== header.epoch
        ) {
          this.#sendBinary(sub.viewer.socket, stream.config);
          sub.pacer.markConfigSent(header.epoch);
        }
        sub.delivered = true;
        this.#sendBinary(sub.viewer.socket, raw, key ? sub : undefined);
      } else {
        if (waiting && !key) diagnostics.denied["waiting-for-key"]++;
        else {
          diagnostics.denied[congested ? "congested" : "credit-exhausted"]++;
          diagnostics.pacerSkipped = true;
        }
        if (sub.viewer.link.capBps !== prevCap) this.#reconcileRate(stream, now);
        if (sub.pacer.readyForKey && !congested) {
          wantsKeyframe = true;
        }
      }
    }
    if (wantsKeyframe) this.#requestKeyframe(stream, now, "pacer-ready");

    // Acknowledge immediately to producer uplink so producer credit advances without waiting for viewers.
    conn.sink.send(encodeAckRecord(stream.handle, header.epoch, header.sequence));
  }

  #handleProducerConfig(stream: MediaStreamEntry, raw: Uint8Array, now: number): void {
    if (!stream.producerStarted || (stream.target.kind === "browser" && stream.state === "asleep"))
      return;
    const rec = decodeMediaRecord(raw);
    if (rec.type !== MediaRecordType.CONFIG) return;
    const epoch = rec.body.epoch;
    if (
      epoch < Math.max(stream.epoch, stream.publishedEpoch) ||
      (stream.minGeneration > 0 && epoch >>> 16 < stream.minGeneration)
    ) {
      return;
    }
    if (stream.target.kind === "display") {
      if (
        epoch <= stream.withheldThrough ||
        rec.body.geometryRevision !== epoch ||
        !rec.body.displayWindow
      )
        return;
      if (epoch > stream.epoch) {
        stream.poster = null;
        const hadReason = stream.reason !== undefined;
        stream.reason = undefined;
        if (stream.state !== "starting" || stream.publishedEpoch < epoch || hadReason) {
          this.#publishState(stream, "starting", epoch);
        }
      }
    }
    if (epoch > stream.epoch)
      this.#advanceEpoch(stream, epoch, now, rec.body.captureWidth, rec.body.captureHeight);
    // Exact-size copy so the cached CONFIG never pins a socket's receive slab.
    const kept = copyExact(raw);
    stream.codec = rec.body.codec;
    stream.config = kept;
    stream.configEpoch = epoch;
    stream.viewportLongSide = Math.max(rec.body.viewportWidth, rec.body.viewportHeight);
    const hadAspect = stream.hasCaptureAspect;
    stream.rateAtMs = now;
    if (rec.body.captureWidth > 0 && rec.body.captureHeight > 0) {
      stream.hasCaptureAspect = true;
      stream.captureAspectWidth = rec.body.captureWidth;
      stream.captureAspectHeight = rec.body.captureHeight;
    } else if (rec.body.viewportWidth > 0 && rec.body.viewportHeight > 0) {
      stream.hasCaptureAspect = true;
      stream.captureAspectWidth = rec.body.viewportWidth;
      stream.captureAspectHeight = rec.body.viewportHeight;
    }
    if (stream.target.kind === "browser") {
      // If a producer sent an epoch's keyframe before its CONFIG, deliver the late CONFIG
      // immediately to viewers already decoding that epoch and schedule one coalesced IDR
      // for decoders (such as native mobile views) that require CONFIG before a keyframe.
      let sentLateConfig = false;
      for (const sub of stream.subscribers) {
        if (sub.pacer.lastAdmittedKeyEpoch === epoch && sub.pacer.lastSentConfigEpoch !== epoch) {
          sub.pacer.markConfigSent(epoch);
          this.#sendBinary(sub.viewer.socket, kept);
          sentLateConfig = true;
        }
      }
      if (sentLateConfig) this.#requestKeyframe(stream, now, "late-config");
      if (!hadAspect && stream.hasCaptureAspect) this.#reconcileRate(stream, now);
      return;
    }
    for (const sub of stream.subscribers) {
      sub.pacer.markConfigSent(epoch);
      this.#sendBinary(sub.viewer.socket, kept);
    }
  }

  /** A new epoch restarts every viewer at its first keyframe, which the producer now owes. */
  #advanceEpoch(
    stream: MediaStreamEntry,
    epoch: number,
    now: number,
    width: number,
    height: number,
  ): void {
    stream.diagnostics.record({
      type: "epoch",
      atMs: now,
      previousEpoch: stream.epoch,
      epoch,
      width,
      height,
    });
    if (stream.diagnostics.burst("epochs", now)) this.#logDiagnostics(stream, "epochs");
    stream.epoch = epoch;
    stream.lastSequence = 0;
    if (stream.subscribers.size > 0) stream.pictureOwedSinceMs ??= now;
    for (const sub of stream.subscribers) {
      sub.pacer.onEpochChanged(epoch);
    }
  }

  #handleProducerState(stream: MediaStreamEntry, raw: Uint8Array, now: number): void {
    const record = decodeMediaRecord(raw);
    if (record.type !== MediaRecordType.STATE || !stream.producerStarted) return;
    const { state, epoch } = record.body;
    // The browser broker owns sleep/wake. A producer can still withhold a protected picture.
    if (
      stream.target.kind === "browser" &&
      (state !== "protected" || epoch >>> 16 < stream.minGeneration)
    )
      return;
    const reason = record.body.reason ?? (state === "failed" ? "capture-failed" : undefined);
    if (epoch < Math.max(stream.epoch, stream.publishedEpoch) || state === "live") return;
    if (state === "protected" || state === "failed" || state === "asleep") {
      stream.withheldThrough = Math.max(stream.withheldThrough, epoch);
      stream.epoch = epoch;
      stream.config = null;
      stream.viewportLongSide = 0;
      stream.poster = null;
      stream.pictureOwedSinceMs = null;
      stream.firstPictureDeadlineMs = null;
      this.#cancelKeyRequest(stream);
      for (const sub of stream.subscribers) {
        sub.delivered = false;
        sub.pacer.resetInFlight();
      }
    } else {
      if (epoch <= stream.withheldThrough || (epoch === stream.epoch && stream.state === "live"))
        return;
      if (stream.subscribers.size > 0) stream.pictureOwedSinceMs ??= now;
    }
    stream.reason = reason;
    this.#publishState(stream, state, epoch);
    if (state === "failed")
      this.#options.onProducerFailure?.(
        this.#streamIdentity(stream),
        reason ?? "capture-failed",
        true,
      );
  }

  #streamIdentity(stream: MediaStreamEntry): MediaStreamIdentity {
    return { stream: stream.handle, targetKey: stream.targetKey, target: stream.target };
  }

  #handleProducerPoster(stream: MediaStreamEntry, raw: Uint8Array): void {
    const parsed = readPosterRecord(raw);
    const epoch = parsed.header.epoch;
    if (
      !stream.producerStarted ||
      stream.state === "asleep" ||
      (stream.withheldThrough >= 0 && stream.state !== "live") ||
      epoch <= stream.withheldThrough ||
      epoch < Math.max(stream.epoch, stream.publishedEpoch) ||
      epoch >>> 16 < stream.minGeneration ||
      (stream.lastSequence > 0 && epoch === stream.epoch && stream.documentFrameEpoch === null) ||
      (stream.target.kind === "display" && (stream.state !== "live" || epoch !== stream.epoch))
    )
      return;
    // Exact-size copy after validation/drop guards so cached POSTER never pins a socket receive slab.
    const kept = copyExact(raw);
    const poster = readPosterRecord(kept);
    stream.poster = kept;
    this.#options.onPoster?.({
      ...this.#streamIdentity(stream),
      documentId: stream.documentId,
      payload: poster.payload,
      width: poster.header.width,
      height: poster.header.height,
    });
    for (const sub of stream.subscribers) {
      if (!sub.delivered) this.#sendBinary(sub.viewer.socket, kept);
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
          if (sub.pacer.onAck(ack.epoch, ack.sequence, now)) {
            this.#pingViewer(viewer);
            if (sub.pacer.readyForKey && !this.#congested(sub)) {
              this.#requestKeyframe(sub.stream, now, "pacer-ready");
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
          if (result.accepted) this.#requestKeyframe(sub.stream, now, "viewer-keyreq", true);
          return;
        }
        case MediaRecordType.RATE: {
          const rate = readRateRecord(raw);
          const sub = viewer.subscriptions.get(rate.stream);
          if (!sub) return;
          if (rate.maxLongSide > 0) {
            const clamped = clampLongSide(rate.maxLongSide);
            if (clamped !== sub.viewLongSide) {
              // A passive viewer resizing must not keep restarting the driver's debounce.
              const view = this.#targetLongSide(sub.stream);
              sub.viewLongSide = clamped;
              if (view !== this.#targetLongSide(sub.stream)) {
                sub.stream.smallUpscale = null;
                sub.stream.profileAtMs = now + defaultProfileHysteresisMs;
              }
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
          const { requestId, stream } = rec.body;
          if (requestId !== undefined) {
            const alias = viewer.aliases.get(requestId);
            if (stream === undefined || alias?.sub.stream.handle === stream) {
              viewer.pendingRequests.delete(requestId);
              if (alias) this.#removeAlias(alias);
            }
          } else if (stream !== undefined) {
            const sub = viewer.subscriptions.get(stream);
            if (sub) for (const alias of sub.aliases) this.#removeAlias(alias);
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
    if (
      viewer.pendingRequests.size >= defaultMaxPendingSubscribesPerViewer ||
      viewer.aliases.size + viewer.pendingRequests.size >= defaultMaxSubscriptionsPerViewer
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

    viewer.pendingRequests.set(body.requestId, body);
    let auth: MediaViewerAuthorization;
    try {
      auth = await this.#options.authorizeViewer({
        ...viewer.identity,
        target: body.target,
        mode: body.mode,
      });
    } catch {
      auth = { allowed: false, code: mediaCloseCodes.accessEnded, reason: "Authorization failed" };
    }

    if (
      viewer.closed ||
      viewer.socket.readyState !== viewer.socket.OPEN ||
      viewer.pendingRequests.get(body.requestId) !== body
    ) {
      if (auth.allowed) auth.onDetached?.();
      return;
    }

    viewer.pendingRequests.delete(body.requestId);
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

    this.#join(viewer, body, auth);
    this.#armSweep();
  }

  #join(
    viewer: ViewerConnection,
    body: MediaSubscribeBody,
    auth: Extract<MediaViewerAuthorization, { allowed: true }>,
    retarget = false,
  ): void {
    const target = body.target;
    const now = this.#now();
    let stream = this.#streamsByTarget.get(auth.targetKey);
    const returning = stream?.warmExpiresAtMs != null;
    if (!stream) {
      const handle = this.#nextHandle++;
      stream = {
        handle,
        targetKey: auth.targetKey,
        target,
        producerId: auth.producerId,
        warmPolicy: auth.warmPolicy,
        reason: auth.reason,
        withheldThrough: -1,
        documentId: auth.documentId ?? null,
        documentFrameEpoch: null,
        // The producer's OPEN, CONFIG and frames say what it encodes.
        codec: undefined,
        state: auth.state === "asleep" ? "asleep" : "starting",
        epoch: 0,
        publishedEpoch: 0,
        minGeneration: 0,
        lastSequence: 0,
        pictureOwedSinceMs: null,
        firstPictureDeadlineMs: null,
        keyRequestedAtMs: -Infinity,
        pendingKeyRequest: null,
        diagnostics: new StreamDiagnostics(),
        producerGraceUntilMs: null,
        producerStarted: false,
        warmExpiresAtMs: null,
        maxBitrateBps: MEDIA_INITIAL_BITRATE_BPS,
        maxFps: defaultMaxFps,
        maxLongSide: defaultMaxLongSide,
        bitrateAtMs: -Infinity,
        profileAtMs: null,
        rateAtMs: Infinity,
        rateDownscale: null,
        lastRateDownscaleAtMs: -Infinity,
        smallUpscale: null,
        lastDriver: null,
        hasCaptureAspect: false,
        viewportLongSide: 0,
        // Browser panes tend to be squarer than a whole screen. Budget at 4:3 until CONFIG.
        captureAspectWidth: target.kind === "browser" ? 4 : 16,
        captureAspectHeight: target.kind === "browser" ? 3 : 10,
        config: null,
        configEpoch: 0,
        poster: null,
        subscribers: new Set(),
      };
      this.#streamsByHandle.set(handle, stream);
      this.#streamsByTarget.set(auth.targetKey, stream);
    } else {
      // Cancel warm linger immediately on rejoin!
      stream.warmExpiresAtMs = null;
      if (auth.documentId !== undefined) this.#setDocument(stream, auth.documentId);
    }

    const previous = viewer.aliases.get(body.requestId);
    const existing = viewer.subscriptions.get(stream.handle);
    const keyReason =
      retarget || (previous && previous.sub.stream !== stream)
        ? "retarget"
        : returning || existing
          ? "resubscribe"
          : "join";
    const sub: ViewerSubscription = existing ?? {
      viewer,
      stream,
      aliases: new Set(),
      pacer: new ViewerStreamPacer(stream.handle, viewer.link),
      maxLongSide: clampLongSide(body.maxLongSide),
      viewLongSide: clampLongSide(body.viewLongSide),
      delivered: false,
    };
    const alias: ViewerAlias = {
      sub,
      request: body,
      onDetached: auth.onDetached,
      canWake: auth.canWake,
      reauthorizing: false,
    };
    viewer.aliases.set(body.requestId, alias);
    sub.aliases.add(alias);
    viewer.subscriptions.set(stream.handle, sub);
    stream.subscribers.add(sub);
    if (previous) this.#removeAlias(previous);
    this.#updateAliasLimits(sub);

    this.#sendBinary(
      viewer.socket,
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: stream.handle,
        body: {
          ...(target.kind === "browser"
            ? { sessionId: target.sessionId, surfaceId: target.surfaceId }
            : {}),
          requestId: body.requestId,
          ...(stream.codec !== undefined ? { codec: stream.codec } : {}),
        },
      }),
    );
    auth.onAttached?.({
      stream: stream.handle,
      close: (reason, code) => this.#closeAlias(alias, reason, code),
    });
    if (!sub.aliases.has(alias)) return;
    if (existing && previous?.sub !== existing) {
      if (stream.producerStarted) {
        stream.profileAtMs = now;
        this.#reconcileRate(stream, now);
        this.#requestKeyframe(stream, now, keyReason);
      }
      return;
    }
    // Replacing the same requestId on the same stream sends a fresh OPEN which resets
    // client decoder state: require a fresh key and re-pair CONFIG without dropping wire credit.
    if (existing && previous?.sub === existing) {
      sub.pacer.invalidateConfigAndKey();
    }

    // Sleeping tab: STATE asleep + poster, and the tab is never woken.
    // Trust fresh `auth.state` when the broker says the tab is awake so a stale
    // `stream.state === "asleep"` never traps a viewer after a missed wake notice.
    if (auth.state === "asleep" && !stream.producerStarted) {
      stream.state = "asleep";
      this.#sendBinary(viewer.socket, this.#stateRecord(stream));
      if (stream.poster) this.#sendBinary(viewer.socket, stream.poster);
      return;
    }
    if (stream.state === "asleep") {
      stream.reason = undefined;
      stream.state = "starting";
    }

    if (stream.target.kind === "display" && stream.config) {
      this.#sendBinary(viewer.socket, stream.config);
      sub.pacer.markConfigSent(stream.configEpoch);
    }
    this.#sendBinary(viewer.socket, this.#stateRecord(stream));
    if (stream.poster) this.#sendBinary(viewer.socket, stream.poster);

    if (stream.producerStarted) {
      if (this.#targetLongSide(stream) !== stream.maxLongSide) stream.profileAtMs = now;
      this.#reconcileRate(stream, now);
      this.#requestKeyframe(stream, now, keyReason);
      return;
    }
    stream.producerStarted = true;
    stream.pictureOwedSinceMs = now;
    stream.firstPictureDeadlineMs =
      auth.firstPictureTimeoutMs !== undefined ? now + auth.firstPictureTimeoutMs : null;
    this.#startAtViewerRate(stream, now);
  }

  #startAtViewerRate(stream: MediaStreamEntry, now: number): void {
    // The view can change while a tab sleeps or its producer is disconnected.
    stream.maxBitrateBps = this.#targetBitrate(stream);
    stream.maxLongSide = this.#rateLongSide(stream, this.#targetLongSide(stream), now);
    this.#startProducer(stream);
  }

  #updateAliasLimits(sub: ViewerSubscription): void {
    sub.maxLongSide = Math.min(
      ...[...sub.aliases].map(({ request }) => clampLongSide(request.maxLongSide)),
    );
    sub.viewLongSide = Math.max(
      ...[...sub.aliases].map(({ request }) => clampLongSide(request.viewLongSide)),
    );
  }

  #closeAlias(alias: ViewerAlias, reason: string, code: number): void {
    const {
      sub: { viewer, stream },
      request,
    } = alias;
    if (viewer.aliases.get(request.requestId) !== alias) return;
    this.#sendBinary(
      viewer.socket,
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: stream.handle,
        body: {
          requestId: request.requestId,
          reason,
          code,
          tryAgain: code === mediaCloseCodes.tryAgain,
        },
      }),
    );
    this.#removeAlias(alias);
  }

  #removeAlias(alias: ViewerAlias): void {
    const { sub, request } = alias;
    const { viewer, stream } = sub;
    if (!sub.aliases.delete(alias)) return;
    if (viewer.aliases.get(request.requestId) === alias) viewer.aliases.delete(request.requestId);
    alias.onDetached?.();
    if (!sub.aliases.size) {
      stream.subscribers.delete(sub);
      viewer.subscriptions.delete(stream.handle);
      viewer.link.forgetStream(stream.handle);
    } else {
      this.#updateAliasLimits(sub);
    }

    if (stream.subscribers.size > 0) {
      const now = this.#now();
      if (stream.producerStarted && this.#targetLongSide(stream) !== stream.maxLongSide) {
        stream.profileAtMs = now;
      }
      this.#reconcileRate(stream, now);
      this.#armSweep();
      return;
    }

    // No viewers left: enter bounded warm linger if live/starting so returning is instantaneous.
    if (
      !stream.producerStarted ||
      (stream.warmPolicy === "provider"
        ? stream.producerGraceUntilMs !== null
        : this.#warmLingerMs <= 0)
    ) {
      this.#teardownStream(stream, "no-viewers", true);
      return;
    }

    stream.pictureOwedSinceMs = null;
    this.#cancelKeyRequest(stream);
    stream.rateDownscale = null;
    stream.smallUpscale = null;
    stream.firstPictureDeadlineMs = null;
    // Nobody is owed a picture now: a viewer that returns is owed one afresh, with its own
    // deadline, and never told `failed` for the one before.
    if (stream.target.kind === "browser" && stream.state === "failed") stream.state = "starting";
    if (stream.warmPolicy === "provider") return this.#armSweep();
    if (stream.target.kind === "browser") {
      const previousFps = stream.maxFps;
      stream.maxFps = MEDIA_BROWSER_WARM_FPS;
      this.#sendRate(
        stream,
        this.#now(),
        "warm",
        stream.maxBitrateBps,
        stream.maxLongSide,
        previousFps,
      );
    }
    stream.warmExpiresAtMs = this.#now() + this.#warmLingerMs;
    const warm = Array.from(this.#streamsByHandle.values())
      .filter((s) => s.producerId === stream.producerId && s.warmExpiresAtMs !== null)
      .sort((a, b) => a.warmExpiresAtMs! - b.warmExpiresAtMs!);
    for (const evicted of warm.slice(0, Math.max(0, warm.length - this.#maxWarmPerProducer))) {
      this.#teardownStream(evicted, "warm-capacity", true);
    }
    this.#armSweep();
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
    for (const alias of sub.aliases) this.#removeAlias(alias);
  }

  #restartProducerStream(stream: MediaStreamEntry, now: number): void {
    const nextGen = Math.max(stream.minGeneration + 1, (stream.epoch >>> 16) + 1, 2);
    if (nextGen > 0xffff) {
      this.#teardownStream(stream, "epoch-exhausted", true);
      return;
    }
    stream.minGeneration = nextGen;
    stream.state = "starting";
    stream.rateDownscale = null;
    stream.smallUpscale = null;
    stream.lastSequence = 0;
    stream.warmExpiresAtMs = null;
    stream.producerGraceUntilMs = null;
    stream.pictureOwedSinceMs = now;
    this.#cancelKeyRequest(stream);
    stream.producerStarted = true;
    for (const sub of stream.subscribers) sub.pacer.resetInFlight();
    this.#broadcast(stream, this.#stateRecord(stream));
    this.#startAtViewerRate(stream, now);
  }

  #enterProducerGrace(producerId: string, reason: string): void {
    const now = this.#now();
    for (const stream of Array.from(this.#streamsByHandle.values())) {
      if (stream.producerId !== producerId) continue;
      if (stream.target.kind === "display") {
        this.#teardownStream(stream, "producer-lost", true);
        continue;
      }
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
    this.#armSweep();
  }

  #startProducer(targetStream: MediaStreamEntry): void {
    // Nothing would carry pictures from a producer with no media link: it starts when one
    // attaches, and the picture deadline runs meanwhile.
    const { producerId } = targetStream;
    if (producerId === null || !this.#producers.has(producerId)) {
      if (targetStream.target.kind === "display")
        targetStream.producerGraceUntilMs = this.#now() + this.#producerGraceMs;
      return;
    }
    targetStream.producerGraceUntilMs = null;
    void this.#options
      .startProducer({
        ...this.#streamIdentity(targetStream),
        producerId,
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
        const reason =
          error instanceof Error &&
          (error.message === "capacity" ||
            (targetStream.target.kind === "display" && error.message === "capture-timeout"))
            ? error.message
            : "producer-start-failed";
        this.#teardownStream(targetStream, reason, targetStream.target.kind === "display");
      });
  }

  #teardownStream(
    stream: MediaStreamEntry,
    reason: string,
    notifyProducer: boolean,
    explicitCode?: number,
  ): void {
    if (this.#streamsByHandle.get(stream.handle) !== stream) return;
    this.#cancelKeyRequest(stream);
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
      for (const alias of sub.aliases) {
        sub.viewer.aliases.delete(alias.request.requestId);
        alias.onDetached?.();
      }
      sub.aliases.clear();
      this.#sendBinary(sub.viewer.socket, closeRecord);
    }
    stream.subscribers.clear();

    if (notifyProducer && stream.producerStarted) {
      stream.producerStarted = false;
      this.#stopProducer(stream);
    }

    this.#armSweep();
    this.#logDiagnostics(stream, "teardown", reason);
  }

  #stopProducer(stream: MediaStreamEntry): void {
    if (stream.producerId === null) return;
    void this.#options
      .stopProducer({
        ...this.#streamIdentity(stream),
        producerId: stream.producerId,
      })
      .catch(() => undefined);
  }

  /** Decoder retries can re-ask for an owed picture, never extending its deadline. */
  #requestKeyframe(
    stream: MediaStreamEntry,
    now: number,
    reason: KeyRequestReason,
    force = false,
  ): void {
    if (
      !stream.producerStarted ||
      stream.state === "asleep" ||
      stream.state === "protected" ||
      (!force && stream.pictureOwedSinceMs !== null)
    )
      return;
    stream.pictureOwedSinceMs ??= now;
    const dueAtMs = stream.keyRequestedAtMs + keyRequestCoalesceMs;
    if (now >= dueAtMs) return this.#sendKeyRequest(stream, now, reason);
    if (stream.pendingKeyRequest) return;
    stream.pendingKeyRequest = { dueAtMs, reason };
  }

  #cancelKeyRequest(stream: MediaStreamEntry): void {
    if (!stream.pendingKeyRequest) return;
    stream.pendingKeyRequest = null;
  }

  #sendKeyRequest(stream: MediaStreamEntry, now: number, reason: KeyRequestReason): void {
    stream.keyRequestedAtMs = now;
    this.#cancelKeyRequest(stream);
    if (stream.producerId === null) return;
    const producer = this.#producers.get(stream.producerId);
    if (!producer) return;
    stream.diagnostics.record({ type: "KEYREQ", atMs: now, epoch: stream.epoch, reason });
    producer.sink.send(encodeKeyReqRecord(stream.handle, stream.epoch));
  }

  #publishState(
    stream: MediaStreamEntry,
    state: MediaStreamLifecycleState,
    epoch = Math.max(stream.epoch, stream.publishedEpoch),
  ): void {
    stream.state = state;
    if (state !== "live") {
      stream.rateDownscale = null;
      stream.smallUpscale = null;
    }
    stream.publishedEpoch = Math.max(stream.publishedEpoch, epoch);
    this.#options.onProducerState?.(this.#streamIdentity(stream), {
      state,
      epoch,
      ...(stream.reason ? { reason: stream.reason } : {}),
    });
    this.#broadcast(stream, this.#stateRecord(stream, epoch));
  }

  #stateRecord(
    stream: MediaStreamEntry,
    epoch = Math.max(stream.epoch, stream.publishedEpoch),
  ): Uint8Array {
    return encodeControlRecord({
      type: MediaRecordType.STATE,
      stream: stream.handle,
      body: {
        state: stream.state,
        epoch,
        ...(stream.reason
          ? { reason: stream.reason }
          : stream.state === "failed"
            ? { reason: "no-picture" }
            : {}),
      },
    });
  }

  #broadcast(stream: MediaStreamEntry, record: Uint8Array): void {
    for (const sub of stream.subscribers) this.#sendBinary(sub.viewer.socket, record);
  }

  /** bufferedAmount covers the whole socket, once per stream regardless of aliases. */
  #congested(sub: ViewerSubscription): boolean {
    const { viewer } = sub;
    const queued = viewer.socket.bufferedAmount;
    if (!queued) return false;
    if (viewer.subscriptions.size === 1 && !viewer.writingKeys.size)
      return queued > (sub.stream.maxBitrateBps / 8_000) * maxQueuedMs;

    let total = 0;
    let control = 0;
    for (const active of viewer.subscriptions.values()) {
      const { stream } = active;
      if (!stream.producerStarted || stream.state === "protected" || stream.state === "asleep")
        continue;
      total += stream.maxBitrateBps;
      if (hasControlAlias(active)) control += stream.maxBitrateBps;
    }
    // Reserve half the control streams' share for interactive work. Bound the
    // aggregate even if a viewer has subscribed to many simultaneous streams.
    const share = control && !hasControlAlias(sub) ? 1 - control / (2 * total) : 1;
    const budget = (Math.min(total, MEDIA_MAX_BITRATE_BPS) / 8_000) * maxQueuedMs * share;
    let charged = queued;
    for (const [handle, excess] of viewer.writingKeys)
      if (handle !== sub.stream.handle) charged -= excess;
    return charged > budget;
  }

  /**
   * Never above the smallest picture any viewer decodes; within that, as large as the
   * largest view among those driving (control viewers when present).
   */
  #targetLongSide(stream: MediaStreamEntry): number {
    if (stream.subscribers.size === 0) return stream.maxLongSide;
    let priority = -1;
    let largest = 0;
    for (const sub of stream.subscribers) {
      const rank = driverPriority(sub);
      if (rank < priority) continue;
      largest = rank > priority ? sub.viewLongSide : Math.max(largest, sub.viewLongSide);
      priority = rank;
    }
    const side = Math.min(this.#decodableLongSide(stream), largest);
    return stream.target.kind === "display"
      ? Math.max(displayMinMaxLongSide, Math.min(displayMaxMaxLongSide, side))
      : side;
  }

  #decodableLongSide(stream: MediaStreamEntry): number {
    let smallest = defaultHardMaxLongSide;
    for (const sub of stream.subscribers) smallest = Math.min(smallest, sub.maxLongSide);
    return smallest;
  }

  #targetBitrate(stream: MediaStreamEntry): number {
    let cap = MEDIA_MAX_BITRATE_BPS;
    let priority = -1;
    for (const sub of stream.subscribers) {
      const rank = driverPriority(sub);
      if (rank < priority) continue;
      const subCap = sub.viewer.link.capBps ?? MEDIA_MAX_BITRATE_BPS;
      cap = rank > priority ? subCap : Math.min(cap, subCap);
      priority = rank;
    }
    return cap;
  }

  #rateLongSide(stream: MediaStreamEntry, view: number, now: number): number {
    stream.rateAtMs = Infinity;
    const isDisplay = stream.target.kind === "display";
    const effectiveCap =
      stream.maxBitrateBps >= MEDIA_MAX_BITRATE_BPS ? null : stream.maxBitrateBps;
    const minFloor = isDisplay ? displayMinMaxLongSide : Math.min(view, 640);
    // Display `viewportLongSide` tracks encoded raster pixels rather than logical window
    // dimensions, so use a fixed 1x legibility floor independent of previous raster size.
    const oneXFloor = isDisplay
      ? Math.min(view, Math.max(displayMinMaxLongSide, 1280))
      : Math.min(view, Math.max(1280, Math.min(1600, stream.viewportLongSide)));
    const twoXCap =
      !isDisplay && stream.viewportLongSide > 0
        ? Math.min(view, Math.max(oneXFloor, stream.viewportLongSide * 2))
        : view;
    const computeTarget = (capBps: number | null): number => {
      if (isDisplay) {
        const raw = motionFirstLongSide(
          capBps,
          stream.captureAspectWidth,
          stream.captureAspectHeight,
          displayMinMaxLongSide,
          oneXFloor,
          Math.min(view, displayMaxMaxLongSide),
        );
        return Math.max(displayMinMaxLongSide, Math.min(displayMaxMaxLongSide, raw));
      }
      return motionFirstLongSide(
        capBps,
        stream.captureAspectWidth,
        stream.captureAspectHeight,
        minFloor,
        oneXFloor,
        view,
        twoXCap,
      );
    };
    const target = computeTarget(effectiveCap);

    // Once the first browser CONFIG arrives, even a correction to the startup
    // estimate must survive the normal downscale hold before changing encoders.
    if (stream.state !== "live" && (isDisplay || !stream.hasCaptureAspect)) {
      stream.rateDownscale = null;
      return Math.min(view, target);
    }

    const current = Math.min(stream.maxLongSide, view);
    if (current - target < minProfileStep) {
      stream.rateDownscale = null;
      if (target <= current) return current;
      // Avoid flapping back up immediately after a rate-driven downscale or on the
      // estimator's sawtooth boundary: require upscale hold + 15% bitrate headroom.
      if (effectiveCap !== null) {
        if (now - stream.lastRateDownscaleAtMs < resolutionUpscaleHoldMs) {
          stream.rateAtMs = stream.lastRateDownscaleAtMs + resolutionUpscaleHoldMs;
          return current;
        }
        const headroomTarget = computeTarget(Math.floor(effectiveCap / resolutionUpscaleHeadroom));
        return Math.max(current, Math.min(view, headroomTarget));
      }
      return Math.min(view, target);
    }

    const pending = (stream.rateDownscale ??= { sinceMs: now, longSide: target });
    // An even lower cap starts a separate step after this one. A partial recovery can
    // already justify a smaller step over the same interval.
    pending.longSide = Math.max(pending.longSide, target);
    const below30 =
      effectiveCap !== null &&
      legibleLongSide(
        effectiveCap,
        stream.captureAspectWidth,
        stream.captureAspectHeight,
        1,
        view,
        30,
      ) < current;
    const holdMs = below30 ? motionDownscaleMs : resolutionDownscaleMs;
    if (now - pending.sinceMs < holdMs) {
      stream.rateAtMs = pending.sinceMs + holdMs;
      return current;
    }
    if (pending.longSide - target >= minProfileStep) stream.rateAtMs = now;
    stream.rateDownscale = null;
    stream.lastRateDownscaleAtMs = now;
    return Math.min(current, pending.longSide);
  }

  #bitrateDueAt(stream: MediaStreamEntry, next: number): number {
    if (next < stream.maxBitrateBps) return -Infinity;
    if (next === stream.maxBitrateBps) return Infinity;
    if (
      next < MEDIA_MAX_BITRATE_BPS &&
      (next - stream.maxBitrateBps) / Math.max(1, stream.maxBitrateBps) < 0.1
    )
      return Infinity;
    return stream.bitrateAtMs + 300;
  }

  #reconcileRate(stream: MediaStreamEntry, now: number, reason?: RateReason): void {
    if (!stream.producerStarted || stream.subscribers.size === 0) return;

    const nextCap = this.#targetBitrate(stream);

    const prevFps = stream.maxFps;
    const prevLongSide = stream.maxLongSide;
    let changed = prevFps !== defaultMaxFps;
    if (changed) reason = "resume";
    stream.maxFps = defaultMaxFps;
    const prevBitrate = stream.maxBitrateBps;
    if (now >= this.#bitrateDueAt(stream, nextCap)) {
      stream.maxBitrateBps = nextCap;
      stream.bitrateAtMs = now;
      changed = true;
    }
    const lanPromoted =
      prevBitrate < MEDIA_UNPROVEN_CEILING_BPS &&
      stream.maxBitrateBps >= MEDIA_UNPROVEN_CEILING_BPS;

    const view = this.#targetLongSide(stream);
    const next = this.#rateLongSide(stream, view, now);
    // A final, sub-rung step to native size is worthwhile for text only after
    // that exact target has held continuously. A dip or a new view restarts it.
    const smallUpscale =
      stream.target.kind === "browser" &&
      next === view &&
      next > stream.maxLongSide &&
      next - stream.maxLongSide < minProfileStep;
    if (!smallUpscale) stream.smallUpscale = null;
    else if (stream.smallUpscale?.longSide !== next) {
      stream.smallUpscale = { longSide: next, sinceMs: now };
    }
    if (
      next < Math.min(view, stream.maxLongSide) ||
      (lanPromoted && next > stream.maxLongSide && next >= view)
    ) {
      stream.profileAtMs = now;
    } else if (next !== stream.maxLongSide) {
      // Bitrate-driven upscales during Startup coalesce briefly so fast WAN ramps
      // avoid multiple back-to-back encoder recreations and IDR bursts.
      const hysteresisMs =
        next > stream.maxLongSide && stream.maxBitrateBps < MEDIA_MAX_BITRATE_BPS
          ? bitrateUpscaleHysteresisMs
          : defaultProfileHysteresisMs;
      stream.profileAtMs ??= now + hysteresisMs;
    }
    if (
      stream.profileAtMs !== null &&
      now >= stream.profileAtMs &&
      (!stream.smallUpscale || now - stream.smallUpscale.sinceMs >= smallUpscaleHoldMs)
    ) {
      stream.profileAtMs = null;
      // Hysteresis spares small jitter, never a picture a viewer cannot decode.
      const decodable = this.#decodableLongSide(stream);
      if (
        stream.maxLongSide > decodable ||
        (next > stream.maxLongSide &&
          (next - stream.maxLongSide >= minProfileStep || next >= Math.min(view, decodable))) ||
        stream.maxLongSide - next >= minProfileStep
      ) {
        if (stream.maxLongSide > decodable) reason = "decode-limit";
        else if (next === view && stream.maxBitrateBps === prevBitrate) reason ??= "view";
        stream.maxLongSide = next;
        changed = true;
      }
    }

    if (changed) {
      this.#sendRate(
        stream,
        now,
        reason ?? (lanPromoted ? "lan-promotion" : "bandwidth"),
        prevBitrate,
        prevLongSide,
        prevFps,
      );
    }
  }

  #sendRate(
    stream: MediaStreamEntry,
    now: number,
    reason: RateReason,
    previousBitrateBps: number,
    previousLongSide: number,
    previousFps: number,
  ): void {
    if (stream.producerId === null) return;
    const producer = this.#producers.get(stream.producerId);
    if (!producer) return;
    const display = stream.target.kind === "display";
    const rate = {
      stream: stream.handle,
      maxBitrateBps: stream.maxBitrateBps,
      maxFps: display ? 0 : stream.maxFps,
      maxLongSide: stream.maxLongSide,
    };
    stream.diagnostics.record({
      type: "RATE",
      atMs: now,
      epoch: stream.epoch,
      reason,
      previousBitrateBps,
      previousLongSide,
      previousFps: display ? 0 : previousFps,
      ...rate,
    });
    producer.sink.send(encodeRateRecord(rate));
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

  #sendBinary(socket: WebSocket, bytes: Uint8Array, keySub?: ViewerSubscription): void {
    if (socket.readyState !== socket.OPEN) return;
    // Charge the normal share of one large key to the aggregate. Its bounded
    // excess belongs to the sending stream only, until the socket write drains.
    let writingKey = false;
    if (keySub && !keySub.viewer.writingKeys.has(keySub.stream.handle)) {
      const excess = bytes.byteLength - (keySub.stream.maxBitrateBps / 8_000) * maxQueuedMs;
      if (excess > 0) {
        writingKey = true;
        keySub.viewer.writingKeys.set(
          keySub.stream.handle,
          Math.min(excess, defaultViewerPacingLimits.maxCreditBytes),
        );
      }
    }
    socket.send(bytes, { binary: true }, (error) => {
      if (keySub && writingKey) keySub.viewer.writingKeys.delete(keySub.stream.handle);
      const viewer = this.#viewersBySocket.get(socket);
      if (viewer?.waitingForDrain && !error) {
        viewer.waitingForDrain = false;
        this.#armSweep();
      }
      if (error && socket.readyState === socket.OPEN) {
        socket.close(mediaCloseCodes.tryAgain, "Media send failed");
      }
    });
  }

  // Recompute after producer attach/loss/records, subscription changes, viewer records,
  // pong/input, sleep/wake/dialog and sweep. A single link estimate can affect several streams.
  #armSweep(afterSweep = false): void {
    if (this.#closed || this.#sweeping) return;
    const now = this.#now();
    let at = Infinity;
    for (const stream of this.#streamsByHandle.values()) {
      // Last detach and producer disconnect, including streams without viewers.
      at = Math.min(
        at,
        stream.warmExpiresAtMs ?? Infinity,
        stream.producerGraceUntilMs ?? Infinity,
      );
      if (!stream.producerStarted || !stream.subscribers.size) continue;
      // Start, epoch change, decoder reset or join. Dialogs suspend only the picture clock.
      if (stream.pictureOwedSinceMs !== null && !this.#dialogOpen(stream)) {
        at = Math.min(
          at,
          stream.firstPictureDeadlineMs ??
            stream.pictureOwedSinceMs +
              (stream.state === "failed" ? pictureRestartMs : pictureDeadlineMs),
        );
      }
      at = Math.min(at, stream.pendingKeyRequest?.dueAtMs ?? Infinity, stream.rateAtMs);
      if (stream.profileAtMs !== null)
        at = Math.min(
          at,
          Math.max(
            stream.profileAtMs,
            stream.smallUpscale ? stream.smallUpscale.sinceMs + smallUpscaleHoldMs : -Infinity,
          ),
        );
      // ACKs and stalls on sibling streams share the viewer's cap.
      at = Math.min(at, this.#bitrateDueAt(stream, this.#targetBitrate(stream)));
      for (const sub of stream.subscribers) {
        if (sub.viewer.socket.readyState !== sub.viewer.socket.OPEN) continue;
        at = Math.min(at, sub.pacer.nextSweepAt(now));
        // A queued key waits for a socket write to finish, or the pacer's stuck deadline.
        if (
          sub.pacer.readyForKey &&
          stream.pictureOwedSinceMs === null &&
          stream.state !== "asleep" &&
          stream.state !== "protected"
        ) {
          if (this.#congested(sub)) sub.viewer.waitingForDrain = true;
          else at = Math.min(at, now);
        }
      }
    }
    if (at === this.#timerAt) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timerAt = at;
    this.#timer = null;
    if (at === Infinity) return;
    // A condition that survived its own sweep must not turn into a 1 ms retry loop.
    const delay = Math.ceil(at - now);
    this.#timer = setTimeout(
      () => {
        this.#timer = null;
        this.#timerAt = Infinity;
        this.sweep();
      },
      delay <= 0 ? (afterSweep ? 100 : 1) : Math.min(delay, 2_147_483_647),
    );
    this.#timer.unref();
  }
}

export function targetKeyOf(sessionId: string, surfaceId: string): string {
  return `${sessionId}:${surfaceId}`;
}
