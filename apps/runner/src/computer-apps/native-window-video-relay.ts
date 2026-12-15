import {
  MediaCodec,
  MediaFrameFlags,
  MediaPosterMime,
  MediaRecordType,
  decodeMediaRecord,
  encodeControlRecord,
  encodeFrameRecord,
  encodePosterRecord,
  type MediaControlRecord,
} from "@opensteer/media";
import {
  decodeMacVideoAttachmentRecord,
  displayInputPatienceMs,
  displayMaxMaxLongSide,
  displayMinMaxLongSide,
  displaySourceKey,
  macOwnerInputViewerReplyMs,
  type DisplayInputRefusal,
  type DisplayInputResult,
  type DisplayProducerSource,
  type DisplayStreamId,
  type DisplayStreamReason,
  type HostIntegrationsOperation,
  type IntegrationsModuleEvent,
  type RunnerAuxiliaryFrameFence,
  type MacDisplayWarmSchema,
  type MacWindowVideoStateSchema,
} from "@opensteer/protocol";
import type { z } from "zod";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import { WebSocket } from "ws";
import type { ComputerUseHandler } from "./computer-use-handler.js";
import { ComputerUseBridgeError } from "./computer-use-bridge-client.js";
import {
  inputBytes,
  OrderedInputLane,
  releaseOnly,
  type OrderedInputBatch,
} from "./ordered-input-lane.js";

type VideoOperation = Extract<
  HostIntegrationsOperation,
  {
    type:
      | "host.integrations.mac-owner.input-reset"
      | "host.integrations.mac-owner.input"
      | "host.integrations.display.resolve"
      | "host.integrations.media.start"
      | "host.integrations.media.demand"
      | "host.integrations.media.refresh"
      | "host.integrations.media.stop";
  }
>;
type VideoEvent = Extract<
  IntegrationsModuleEvent,
  {
    type:
      | "runner.integrations.mac-owner.event"
      | "runner.integrations.display.resolved"
      | "runner.integrations.display.source-ended"
      | "runner.integrations.display.source-changed"
      | "runner.integrations.media.stopped";
  }
>;
export type MacVideoEvent = VideoEvent extends infer Event
  ? Event extends VideoEvent
    ? Omit<Event, keyof RunnerAuxiliaryFrameFence>
    : never
  : never;
type MediaStart = Extract<VideoOperation, { type: "host.integrations.media.start" }>;

/** The integrations module's own media uplink, as the relay uses it (`MediaUplink`). */
export interface MacVideoUplink {
  readonly connected: boolean;
  sendRecord(record: Uint8Array): boolean;
  registerLocalStream(stream: number, onHostControl: (record: Uint8Array) => void): () => void;
  onDisconnected(listener: () => void): () => void;
}

/** The helper calls the relay makes, on this Mac's computer use. */
export type MacVideoHelper = Pick<
  ComputerUseHandler,
  | "videoRequest"
  | "openVideoAttachment"
  | "onVideoEvent"
  | "onReadinessChanged"
  | "onGrantsChanged"
  | "revalidateReadiness"
>;

/** One helper frame whose ordered credit is still owed back to the helper. */
interface Credit {
  readonly epoch: number;
  readonly sequence: number;
  acked: boolean;
}
interface Demand {
  /** The Home's last demand revision; an older one is stale. */
  homeRevision: number;
  /** The relay's own helper demand revision: Home demands and RATE share it. */
  revision: number;
  sources: DisplayProducerSource[];
  warm: z.infer<typeof MacDisplayWarmSchema> | undefined;
  maxLongSide: number;
  maxBitrate: number | null;
  dirty: boolean;
  inFlight: boolean;
}
interface Entry {
  readonly id: DisplayStreamId;
  /** The Home's media handle for this capture on the integrations uplink. */
  readonly handle: number;
  readonly deadline: number;
  /** Who may give owner input: the demanded sources and any warm ones. */
  sources: readonly DisplayProducerSource[];
  media: WebSocket | null;
  started: boolean;
  closed: boolean;
  terminal: boolean;
  /** Records go on the uplink connection this capture started on, and on no later one. */
  published: boolean;
  unregister: () => void;
  /** The latest helper frame generation processed, 0 before the first. */
  generation: number;
  /** The highest media epoch handed to the uplink, including states before the first frame. */
  publishedEpoch: number;
  failureReason?: DisplayStreamReason;
  /** The frame size the published CONFIG states for `generation`. */
  config: { readonly width: number; readonly height: number } | null;
  /** The latest forwarded key of `generation`; null withholds deltas until the next key. */
  keySequence: number | null;
  refreshOwed: boolean;
  credits: Credit[];
  readonly demand: Demand;
  endLogged?: boolean;
  /** This stream's owner input, relayed to the helper one batch at a time in arrival order. */
  readonly input: OrderedInputLane<OwnerInput>;
}
type OwnerInputMessage = Extract<VideoOperation, { type: "host.integrations.mac-owner.input" }>;
type OwnerInput = OwnerInputMessage & {
  readonly arrivedAt: number;
  readonly inputDeadline: number;
  readonly mergedSequences?: readonly number[];
};
/**
 * The Home holds at most 128 unanswered batches a stream; a lane as deep never refuses what it
 * admitted, and the byte bound keeps a run of large pastes from growing without end. Releases
 * have 32 batches and 64 KiB more: a person holds at most a few modifiers, keys and buttons at
 * once, and each lets go in a small batch. A batch older than the client's own give-up (10 s),
 * less a margin, is not sent: the person was already told to try again.
 */
const ownerInputLane = {
  maxBatches: 128,
  maxBytes: 4 * 1_048_576,
  maxReleaseBatches: 32,
  maxReleaseBytes: 64 * 1_024,
  maxAgeMs: displayInputPatienceMs - macOwnerInputViewerReplyMs,
} as const;
/** The helper bounds its own settled stop to 3 s; this end waits a little longer. */
const stopRequestMs = 5_000;
/** An unconfirmed stop is asked again this often, a bounded number of times. */
const stopRetryBaseMs = 250;
const stopRetryMaxMs = 2_000;
const stopAttempts = 8;
const helperRequestMs = 5_000;
/** Remembers this many stopped captures so each is reported stopped exactly once. */
const stoppedMemory = 256;
const mediaMinBitrate = 150_000;
const mediaMaxBitrate = 20_000_000;

/**
 * Publishes this Mac's window captures on the integrations module's media uplink. The helper's
 * attachment records become media-wire records under the Home's handle; binary media never
 * enters the integrations or Desktop JSON request queues.
 */
export class NativeWindowVideoRelay {
  readonly #computerUse: MacVideoHelper;
  readonly #uplink: MacVideoUplink;
  readonly #emit: (event: MacVideoEvent) => Promise<void>;
  readonly #streams = new Map<DisplayStreamId, Entry>();
  /** Pending stops, retaining failure reasons for retries until settlement. */
  readonly #stopping = new Map<
    DisplayStreamId,
    { readonly reason: DisplayStreamReason | undefined; readonly inFlight: boolean }
  >();
  readonly #stopped = new Set<DisplayStreamId>();
  readonly #detach: () => void;
  readonly #detachReadiness: () => void;
  readonly #detachGrants: () => void;
  readonly #detachUplink: () => void;
  /** Stops and demands the helper has not answered: a start waits for them to free its slot. */
  #settled: Promise<void>;
  #closed = false;
  readonly #log: (event: string, fields: Readonly<Record<string, string>>) => void;
  constructor(
    computerUse: MacVideoHelper,
    uplink: MacVideoUplink,
    emit: (event: MacVideoEvent) => Promise<void>,
    options: {
      readonly log?: (event: string, fields: Readonly<Record<string, string>>) => void;
      /** The previous relay's teardown on this helper, which a first start waits for. */
      readonly settled?: Promise<void>;
    } = {},
  ) {
    this.#computerUse = computerUse;
    this.#uplink = uplink;
    this.#log = options.log ?? (() => undefined);
    this.#settled = options.settled ?? Promise.resolve();
    this.#emit = emit;
    this.#detachUplink = uplink.onDisconnected(() => {
      for (const entry of this.#streams.values()) this.#unpublish(entry);
    });
    this.#detachReadiness = computerUse.onReadinessChanged((reason) =>
      this.#invalidateOwners(reason),
    );
    this.#detachGrants = computerUse.onGrantsChanged(() => {
      if (
        [...this.#streams.values()].some((entry) =>
          entry.sources.some((source) => source.kind === "owner-view"),
        )
      )
        void computerUse.revalidateReadiness();
    });
    this.#detach = computerUse.onVideoEvent((event) => {
      const entry = this.#streams.get(event.params.streamId);
      if (!entry || entry.closed) return;
      if (event.event === "display.owner-input") {
        if (
          !entry.sources.some(
            (source) => displaySourceKey(source) === displaySourceKey(event.params.source),
          )
        )
          return;
        void this.#emit({ type: "runner.integrations.mac-owner.event", ...event.params }).catch(
          () => this.#stop(entry, "event-send-failed"),
        );
      } else if (event.event === "display.state") {
        this.#state(entry, event.params);
      } else if (event.event === "display.source-ended") {
        void this.#emit({
          type: "runner.integrations.display.source-ended",
          display: "main",
          ...event.params,
        }).catch(() => this.#stop(entry, "event-send-failed"));
      } else {
        void this.#emit({
          type: "runner.integrations.display.source-changed",
          streamId: event.params.streamId,
          source: event.params.source,
        }).catch(() => this.#stop(entry, "event-send-failed"));
      }
    });
  }

  handle(message: VideoOperation): void {
    if (this.#closed) return;
    switch (message.type) {
      case "host.integrations.display.resolve":
        this.#resolve(message);
        return;
      case "host.integrations.media.start":
        this.#begin(message);
        return;
      case "host.integrations.media.stop": {
        const entry = this.#streams.get(message.streamId);
        if (entry) this.#stop(entry);
        else this.#settle(message.streamId);
        return;
      }
      case "host.integrations.mac-owner.input-reset":
      case "host.integrations.mac-owner.input":
        this.#ownerInput(message);
        return;
    }
    const entry = this.#streams.get(message.streamId);
    if (!entry || entry.closed || entry.terminal) return;
    if (message.type === "host.integrations.media.refresh") {
      this.#refresh(entry);
      return;
    }
    const demand = entry.demand;
    if (message.revision <= demand.homeRevision) return;
    demand.homeRevision = message.revision;
    demand.sources = message.sources;
    demand.warm = message.warm;
    if (message.maxLongSide !== undefined) demand.maxLongSide = message.maxLongSide;
    if (message.maxBitrate !== undefined) demand.maxBitrate = message.maxBitrate;
    entry.sources = [...message.sources, ...(message.warm?.sources ?? [])];
    this.#demand(entry);
  }

  #resolve(message: Extract<VideoOperation, { type: "host.integrations.display.resolve" }>): void {
    const expected =
      message.expectedWindowId !== undefined && message.source.kind === "task-session";
    void this.#computerUse
      .videoRequest(
        "display.resolve",
        {
          source: message.source,
          ...(message.ownerInputVersion === 2 ? { ownerInputVersion: 2 } : {}),
          ...(message.expectedWindowId !== undefined
            ? { expectedWindowId: message.expectedWindowId }
            : {}),
        },
        Date.now() + message.timeoutMs,
      )
      .then(
        (result) =>
          this.#emit({
            type: "runner.integrations.display.resolved",
            requestId: message.requestId,
            target: result.target,
            windowId: result.windowId,
          }),
        (error: unknown) =>
          this.#emit({
            type: "runner.integrations.display.resolved",
            requestId: message.requestId,
            target: null,
            // The helper refuses a session whose current window is another one as stale.
            reason:
              expected &&
              error instanceof ComputerUseBridgeError &&
              error.code === "stale-observation"
                ? "window-not-current"
                : "target-unavailable",
          }),
      )
      .catch(() => undefined);
  }

  #begin(message: MediaStart): void {
    if (
      this.#streams.has(message.streamId) ||
      this.#stopping.has(message.streamId) ||
      this.#stopped.has(message.streamId)
    )
      return;
    // A capture publishes on the connection it started on; with none it has nothing to hold.
    if (!this.#uplink.connected) {
      this.#reportStopped(message.streamId);
      return;
    }
    const entry: Entry = {
      id: message.streamId,
      handle: message.stream,
      deadline: Date.now() + message.timeoutMs,
      sources: message.sources,
      media: null,
      started: false,
      closed: false,
      terminal: false,
      published: true,
      unregister: () => undefined,
      generation: 0,
      publishedEpoch: 0,
      config: null,
      keySequence: null,
      refreshOwed: false,
      credits: [],
      demand: {
        homeRevision: 0,
        revision: 0,
        sources: message.sources,
        warm: undefined,
        maxLongSide: message.maxLongSide,
        maxBitrate: message.maxBitrate,
        dirty: false,
        inFlight: false,
      },
      input: this.#ownerInputLane(message.streamId),
    };
    this.#streams.set(entry.id, entry);
    entry.unregister = this.#uplink.registerLocalStream(entry.handle, (record) =>
      this.#hostRecord(entry, record),
    );
    this.#publish(entry, {
      type: MediaRecordType.OPEN,
      stream: entry.handle,
      body: { codec: MediaCodec.H264_ANNEX_B },
    });
    void this.#settled
      .then(() => this.#start(entry, message))
      .catch((error: unknown) =>
        this.#fail(
          entry,
          Date.now() >= entry.deadline
            ? "capture-timeout"
            : error instanceof ComputerUseBridgeError && error.code === "busy"
              ? "capacity"
              : "capture-failed",
        ),
      );
  }

  async #start(entry: Entry, message: MediaStart): Promise<void> {
    if (entry.closed || entry.terminal) return;
    if (Date.now() >= entry.deadline) {
      this.#fail(entry, "capture-timeout");
      return;
    }
    const started = await this.#computerUse.videoRequest(
      "display.start",
      {
        streamId: entry.id,
        target: message.target,
        sources: message.sources,
        maxLongSide: message.maxLongSide,
        maxFps: message.maxFps,
        maxBitrate: message.maxBitrate,
      },
      entry.deadline,
    );
    // A stop sent meanwhile reaches the helper after this start, on the same connection.
    if (entry.closed || entry.terminal) return;
    if (Date.now() >= entry.deadline) {
      this.#fail(entry, "capture-timeout");
      return;
    }
    const media = this.#computerUse.openVideoAttachment(started.attachmentToken);
    entry.media = media;
    entry.started = true;
    const mediaEnded = (reason: string) => {
      this.#ended(entry, reason);
      if (entry.terminal || entry.closed) return;
      // The native final state and media close use separate sockets. A control
      // round trip observes any earlier native state before classifying this close.
      void this.#computerUse
        .videoRequest("display.refresh", { streamId: entry.id }, Date.now() + helperRequestMs)
        .catch(() => undefined)
        .then(() => {
          this.#fail(entry, Date.now() >= entry.deadline ? "capture-timeout" : "capture-failed");
        });
    };
    media.on("error", () => mediaEnded("media-socket-error"));
    media.on("close", () => mediaEnded("media-socket-close"));
    media.on("message", (raw, binary) => {
      if (!binary) {
        this.#fail(entry, "capture-failed");
        return;
      }
      this.#attachmentRecord(entry, rawDataBuffer(raw));
    });
    if (entry.demand.dirty) this.#demand(entry);
  }

  /** One helper attachment record: a frame or the quiet poster of a generation. */
  #attachmentRecord(entry: Entry, bytes: Uint8Array): void {
    if (entry.closed || entry.terminal) return;
    let record: ReturnType<typeof decodeMacVideoAttachmentRecord>;
    try {
      record = decodeMacVideoAttachmentRecord(bytes);
    } catch {
      this.#fail(entry, "capture-failed");
      return;
    }
    if (record.header.streamId !== entry.id) return;
    // Unpublished, the helper's credit is withheld: it idles until the Home stops it.
    if (!entry.published) return;
    if (record.kind === "poster") {
      const { generation, width, height } = record.header;
      if (generation !== entry.generation || entry.config === null) return;
      this.#publishBytes(entry, generation, () =>
        encodePosterRecord(
          { mime: MediaPosterMime.JPEG, stream: entry.handle, epoch: generation, width, height },
          record.payload,
        ),
      );
      return;
    }
    const header = record.header;
    const credit: Credit = { epoch: header.generation, sequence: header.sequence, acked: false };
    entry.credits.push(credit);
    if (header.generation < entry.generation) {
      this.#release(entry, credit);
      return;
    }
    if (header.generation > entry.generation) {
      entry.generation = header.generation;
      entry.config = null;
      entry.keySequence = null;
    }
    if (!header.key && entry.keySequence === null) {
      this.#release(entry, credit);
      this.#owesKey(entry);
      return;
    }
    if (
      header.key &&
      (entry.config?.width !== header.width || entry.config.height !== header.height)
    ) {
      // One CONFIG states each generation's picture before its first key.
      if (
        !this.#publish(entry, {
          type: MediaRecordType.CONFIG,
          stream: entry.handle,
          body: {
            epoch: header.generation,
            codec: MediaCodec.H264_ANNEX_B,
            viewportWidth: header.width,
            viewportHeight: header.height,
            captureWidth: header.width,
            captureHeight: header.height,
            deviceScaleFactor: 1,
            geometryRevision: header.generation,
            displayWindow: true,
          },
        })
      ) {
        this.#release(entry, credit);
        this.#owesKey(entry);
        return;
      }
      entry.config = { width: header.width, height: header.height };
    }
    const keySequence = header.key ? header.sequence : entry.keySequence!;
    const sent = this.#publishBytes(entry, header.generation, () =>
      encodeFrameRecord(
        {
          flags: header.key ? MediaFrameFlags.KEY : MediaFrameFlags.NONE,
          codec: MediaCodec.H264_ANNEX_B,
          stream: entry.handle,
          epoch: header.generation,
          sequence: header.sequence,
          keySequence,
          ptsMicros: header.ptsUs,
          width: header.width,
          height: header.height,
        },
        record.payload,
      ),
    );
    if (!sent) {
      // Never handed to the Home: release its credit here and start again from a key.
      this.#release(entry, credit);
      this.#owesKey(entry);
      return;
    }
    if (header.key) {
      entry.keySequence = keySequence;
      entry.refreshOwed = false;
    }
  }

  /** A record the Home sent for this capture's handle on the uplink. */
  #hostRecord(entry: Entry, raw: Uint8Array): void {
    if (!entry.published || entry.closed) return;
    let record: ReturnType<typeof decodeMediaRecord>;
    try {
      record = decodeMediaRecord(raw);
    } catch {
      return;
    }
    switch (record.type) {
      case MediaRecordType.ACK: {
        const credit = entry.credits.find(
          (each) => !each.acked && each.epoch === record.epoch && each.sequence === record.sequence,
        );
        if (credit) this.#release(entry, credit);
        return;
      }
      case MediaRecordType.KEYREQ:
        if (!entry.terminal) this.#refresh(entry);
        return;
      case MediaRecordType.RATE: {
        if (entry.terminal) return;
        const demand = entry.demand;
        const maxLongSide =
          record.maxLongSide > 0
            ? Math.min(displayMaxMaxLongSide, Math.max(displayMinMaxLongSide, record.maxLongSide))
            : demand.maxLongSide;
        const maxBitrate =
          record.maxBitrateBps <= 0
            ? demand.maxBitrate
            : record.maxBitrateBps >= mediaMaxBitrate
              ? null
              : Math.max(mediaMinBitrate, record.maxBitrateBps);
        if (maxLongSide === demand.maxLongSide && maxBitrate === demand.maxBitrate) return;
        demand.maxLongSide = maxLongSide;
        demand.maxBitrate = maxBitrate;
        this.#demand(entry);
        return;
      }
      case MediaRecordType.CLOSE:
        // The Home no longer holds this handle; the capture stays until it is stopped.
        this.#unpublish(entry);
        return;
      default:
        return;
    }
  }

  /** Pays the helper's ordered credit for every frame up to the first one still owed. */
  #release(entry: Entry, credit: Credit): void {
    credit.acked = true;
    while (entry.credits[0]?.acked) {
      const { sequence } = entry.credits.shift()!;
      if (entry.media?.readyState === WebSocket.OPEN)
        entry.media.send(JSON.stringify({ type: "display.ack", sequence }));
    }
  }

  #owesKey(entry: Entry): void {
    entry.keySequence = null;
    if (entry.refreshOwed) return;
    entry.refreshOwed = true;
    this.#refresh(entry);
  }

  #refresh(entry: Entry): void {
    if (!entry.started) return;
    void this.#computerUse
      .videoRequest("display.refresh", { streamId: entry.id }, Date.now() + helperRequestMs)
      .catch(() => this.#fail(entry, "capture-failed"));
  }

  /** Sends the latest coalesced demand: one helper demand at a time, each a new revision. */
  #demand(entry: Entry): void {
    const demand = entry.demand;
    demand.dirty = true;
    if (!entry.started || demand.inFlight || entry.closed || entry.terminal) return;
    demand.inFlight = true;
    const pump = async () => {
      while (demand.dirty && !entry.closed && !entry.terminal) {
        demand.dirty = false;
        demand.revision += 1;
        const work = this.#computerUse.videoRequest(
          "display.demand",
          {
            streamId: entry.id,
            revision: demand.revision,
            sources: demand.sources,
            ...(demand.warm ? { warm: demand.warm } : {}),
            maxLongSide: demand.maxLongSide,
            maxBitrate: demand.maxBitrate,
          },
          Date.now() + helperRequestMs,
        );
        this.#after(work);
        await work;
      }
    };
    void pump()
      .catch(() => this.#fail(entry, "capture-failed"))
      .finally(() => {
        demand.inFlight = false;
      });
  }

  #state(entry: Entry, params: z.infer<typeof MacWindowVideoStateSchema>): void {
    if (entry.terminal) return;
    const epoch = params.generation;
    switch (params.state) {
      case "starting":
      case "live":
        this.#publish(entry, {
          type: MediaRecordType.STATE,
          stream: entry.handle,
          body: { state: params.state, epoch },
        });
        return;
      case "protected":
      case "screen-off":
        this.#publish(entry, {
          type: MediaRecordType.STATE,
          stream: entry.handle,
          body: {
            state: "protected",
            epoch,
            reason: params.reason ?? (params.state === "screen-off" ? "screen-off" : "paused"),
          },
        });
        return;
      case "warming":
        // Warm with no viewers: nothing for the Home to show.
        return;
      case "failed":
        this.#fail(entry, params.reason ?? "capture-failed", epoch);
        return;
      case "stopped":
        // The capture ended for good (window closed, session ended): the stream ends with it.
        this.#ended(entry, params.reason ?? "stopped");
        entry.terminal = true;
        this.#publish(entry, {
          type: MediaRecordType.CLOSE,
          stream: entry.handle,
          body: { reason: params.reason ?? "capture-stopped" },
        });
        this.#stop(entry);
        return;
    }
  }

  #invalidateOwners(reason: string): void {
    for (const entry of this.#streams.values()) {
      const owners = entry.sources.filter((source) => source.kind === "owner-view");
      if (!owners.length) continue;
      for (const source of owners)
        void this.#emit({
          type: "runner.integrations.display.source-changed",
          streamId: entry.id,
          source,
        }).catch(() => undefined);
      this.#stop(entry, reason);
    }
  }

  /**
   * The capture cannot give pictures: viewers are told why while the Home decides what next,
   * and the helper is stopped so its slot settles.
   */
  #fail(entry: Entry, reason: DisplayStreamReason, epoch = entry.publishedEpoch): void {
    if (entry.closed || entry.terminal) return;
    this.#ended(entry, reason);
    entry.terminal = true;
    entry.failureReason = reason;
    this.#publish(entry, {
      type: MediaRecordType.STATE,
      stream: entry.handle,
      body: { state: "failed", epoch: Math.max(epoch, entry.publishedEpoch), reason },
    });
    this.#stop(entry);
  }

  /** Encodes and sends one control record for `entry`; false when it was not handed on. */
  #publish(entry: Entry, record: MediaControlRecord): boolean {
    const epoch =
      record.type === MediaRecordType.STATE || record.type === MediaRecordType.CONFIG
        ? record.body.epoch
        : undefined;
    return this.#publishBytes(entry, epoch, () => encodeControlRecord(record));
  }

  #publishBytes(entry: Entry, epoch: number | undefined, encode: () => Uint8Array): boolean {
    if (!entry.published) return false;
    let bytes: Uint8Array;
    try {
      bytes = encode();
    } catch {
      this.#fail(entry, "capture-failed");
      return false;
    }
    const sent = this.#uplink.sendRecord(bytes);
    if (sent && epoch !== undefined) entry.publishedEpoch = Math.max(entry.publishedEpoch, epoch);
    return sent;
  }

  /** Nothing more for this capture reaches the Home; credit owed through the Home is dropped. */
  #unpublish(entry: Entry): void {
    if (!entry.published) return;
    entry.published = false;
    entry.unregister();
    entry.credits = [];
  }

  #ownerInput(
    message: Extract<
      VideoOperation,
      { type: "host.integrations.mac-owner.input" | "host.integrations.mac-owner.input-reset" }
    >,
  ): void {
    const entry = this.#streams.get(message.streamId);
    if (!entry || entry.closed || entry.terminal) return;
    if (
      !entry.sources.some((source) => displaySourceKey(source) === displaySourceKey(message.source))
    )
      return;
    if (message.type === "host.integrations.mac-owner.input-reset")
      entry.input.reset(displaySourceKey(message.source));
    else {
      const arrivedAt = performance.now();
      if (
        !entry.input.input({
          source: displaySourceKey(message.source),
          bytes: inputBytes(message.events),
          value: {
            ...message,
            arrivedAt,
            inputDeadline:
              arrivedAt +
              (message.timeoutMs ?? displayInputPatienceMs - macOwnerInputViewerReplyMs),
          },
          release: releaseOnly(message.events),
        })
      ) {
        entry.input.reset(displaySourceKey(message.source));
        this.#answerOwnerInput(entry, message, "unavailable");
      }
    }
  }

  #ownerInputLane(streamId: DisplayStreamId): OrderedInputLane<OwnerInput> {
    const entry = () => this.#streams.get(streamId);
    return new OrderedInputLane<OwnerInput>({
      ...ownerInputLane,
      now: () => performance.now(),
      interruptOnReset: true,
      merge: mergeQueuedOwnerInput,
      send: async (message) => {
        const current = entry();
        if (!current) return;
        const deadline = message.inputDeadline;
        const reset = () => current.input.reset(displaySourceKey(message.source));
        const result: DisplayInputResult = await this.#computerUse
          .videoRequest(
            "display.input",
            {
              streamId: message.streamId,
              source: message.source,
              geometry: message.geometry,
              sequence: message.sequence,
              events: message.events,
            },
            deadline,
          )
          .then(
            (answer): DisplayInputResult => {
              if (performance.now() >= deadline) {
                reset();
                return {
                  type: "display.input.result",
                  sequence: message.sequence,
                  outcome: "unknown",
                };
              }
              if (
                answer.outcome === "unknown" ||
                (answer.outcome !== "dispatched" && releaseOnly(message.events))
              )
                reset();
              return { type: "display.input.result", ...answer };
            },
            (error: unknown): DisplayInputResult => {
              reset();
              return {
                type: "display.input.result",
                sequence: message.sequence,
                outcome:
                  error instanceof ComputerUseBridgeError && error.code !== "outcome-unknown"
                    ? "refused"
                    : "unknown",
                reason: inputFailure(error),
              };
            },
          );
        const sequences = message.mergedSequences
          ? [...message.mergedSequences, message.sequence]
          : [message.sequence];
        for (const sequence of sequences) {
          await this.#emit({
            type: "runner.integrations.mac-owner.event",
            streamId: message.streamId,
            source: message.source,
            message: { ...result, sequence },
          }).catch(() => {
            const current = entry();
            if (current) this.#stop(current, "owner-input-failed");
          });
        }
      },
      reset: async (source) => {
        const current = entry();
        const held = current?.sources.find(
          (each): each is Extract<DisplayProducerSource, { kind: "owner-view" }> =>
            each.kind === "owner-view" && displaySourceKey(each) === source,
        );
        if (!current || !held) return;
        await this.#computerUse
          .videoRequest(
            "display.input-reset",
            { streamId: current.id, source: held },
            Date.now() + helperRequestMs,
          )
          .catch(() => this.#stop(current, "owner-input-reset-failed"));
      },
      notSent: (message, expired) => {
        const current = entry();
        if (!current) return;
        if (expired) current.input.reset(displaySourceKey(message.source));
        const sequences = message.mergedSequences
          ? [...message.mergedSequences, message.sequence]
          : [message.sequence];
        for (const sequence of sequences) {
          this.#answerOwnerInput(current, { ...message, sequence }, "unavailable");
        }
      },
    });
  }
  /** Answers a batch that never reached the helper. */
  #answerOwnerInput(entry: Entry, message: OwnerInputMessage, reason: DisplayInputRefusal): void {
    void this.#emit({
      type: "runner.integrations.mac-owner.event",
      streamId: message.streamId,
      source: message.source,
      message: {
        type: "display.input.result",
        sequence: message.sequence,
        outcome: "refused",
        reason,
      },
    }).catch(() => this.#stop(entry, "owner-input-failed"));
  }
  #ended(entry: Entry, reason: string): void {
    entry.input.end();
    if (entry.endLogged) return;
    entry.endLogged = true;
    try {
      this.#log("computer.display.relay-ended", { streamId: entry.id, reason });
    } catch {
      /* Diagnostics cannot interrupt relay teardown. */
    }
  }

  /**
   * Ends a capture: nothing more is published for it, the helper is stopped, and the Home is
   * told `stopped` once the helper settled. `closeReason` ends a capture the Home did not stop,
   * so its stream ends for viewers too.
   */
  #stop(entry: Entry, closeReason?: string): void {
    if (entry.closed) return;
    this.#ended(entry, closeReason ?? "host-stop");
    entry.closed = true;
    this.#streams.delete(entry.id);
    if (closeReason !== undefined && !entry.terminal)
      this.#publish(entry, {
        type: MediaRecordType.CLOSE,
        stream: entry.handle,
        body: { reason: closeReason },
      });
    entry.terminal = true;
    this.#unpublish(entry);
    entry.media?.terminate();
    this.#settle(entry.id, entry.failureReason);
  }

  /** Stops the helper's capture `streamId` and says `stopped` once, after it settled. */
  #settle(streamId: DisplayStreamId, failureReason?: DisplayStreamReason): void {
    const previous = this.#stopping.get(streamId);
    if (previous?.inFlight || this.#stopped.has(streamId)) return;
    const reason = failureReason ?? previous?.reason;
    this.#stopping.set(streamId, { reason, inFlight: true });
    const settled = this.#settled
      .then(() => this.#stopHelper(streamId))
      .then((confirmed) => {
        this.#stopping.delete(streamId);
        if (confirmed) this.#reportStopped(streamId, reason);
        else if (reason !== undefined) this.#stopping.set(streamId, { reason, inFlight: false });
      });
    this.#after(settled);
  }

  /**
   * The helper answers a stop once the capture's resources settled, and also when the capture is
   * already gone. An unconfirmed stop is asked again, a bounded number of times.
   */
  async #stopHelper(streamId: DisplayStreamId): Promise<boolean> {
    for (let attempt = 0; attempt < stopAttempts; attempt += 1) {
      try {
        await this.#computerUse.videoRequest(
          "display.stop",
          { streamId },
          Date.now() + stopRequestMs,
        );
        return true;
      } catch (error) {
        if (!(error instanceof ComputerUseBridgeError) || error.code !== "outcome-unknown")
          return false;
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(stopRetryMaxMs, stopRetryBaseMs * 2 ** attempt)).unref(),
        );
      }
    }
    return false;
  }

  #reportStopped(streamId: DisplayStreamId, reason?: DisplayStreamReason): void {
    if (this.#stopped.has(streamId)) return;
    this.#stopped.add(streamId);
    if (this.#stopped.size > stoppedMemory)
      this.#stopped.delete(this.#stopped.values().next().value!);
    void this.#emit({
      type: "runner.integrations.media.stopped",
      streamId,
      ...(reason === undefined ? {} : { reason }),
    }).catch(() => undefined);
  }

  #after(work: Promise<unknown>): void {
    this.#settled = Promise.allSettled([this.#settled, work]).then(() => undefined);
  }

  /** Ends every capture; resolves once the helper answered every stop. */
  close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#detach();
      this.#detachReadiness();
      this.#detachGrants();
      this.#detachUplink();
      for (const entry of this.#streams.values()) this.#stop(entry);
    }
    return this.#settled;
  }
}

const maxMergedOwnerSequences = 32;
const scrollMergeAnchorTolerance = 0.005;
const scrollMergeIntervalMs = 250;
const mergedSequenceOverheadBytes = 16;

export function mergeQueuedOwnerInput(
  previous: OrderedInputBatch<OwnerInput>,
  next: OrderedInputBatch<OwnerInput>,
): OrderedInputBatch<OwnerInput> | null {
  const prevMsg = previous.value;
  const nextMsg = next.value;
  const existingMerged = prevMsg.mergedSequences?.length ?? 0;
  if (
    existingMerged >= maxMergedOwnerSequences ||
    prevMsg.geometry !== nextMsg.geometry ||
    prevMsg.events.length !== 1 ||
    nextMsg.events.length !== 1
  ) {
    return null;
  }
  const a = prevMsg.events[0]!;
  const b = nextMsg.events[0]!;
  let mergedEvent: (typeof prevMsg.events)[number] | null = null;
  if (
    a.kind === "mouse" &&
    b.kind === "mouse" &&
    a.phase === "move" &&
    b.phase === "move" &&
    a.button === b.button &&
    a.modifiers.length === b.modifiers.length &&
    a.modifiers.every((mod, idx) => mod === b.modifiers[idx])
  ) {
    mergedEvent = b;
  } else if (a.kind === "scroll" && b.kind === "scroll") {
    const anchorClose =
      Math.abs(a.x - b.x) <= scrollMergeAnchorTolerance &&
      Math.abs(a.y - b.y) <= scrollMergeAnchorTolerance;
    const withinGesture =
      nextMsg.arrivedAt >= prevMsg.arrivedAt &&
      nextMsg.arrivedAt - prevMsg.arrivedAt <= scrollMergeIntervalMs;
    const dx = a.dx + b.dx;
    const dy = a.dy + b.dy;
    const xSame = a.dx === 0 || b.dx === 0 || Math.sign(a.dx) === Math.sign(b.dx);
    const ySame = a.dy === 0 || b.dy === 0 || Math.sign(a.dy) === Math.sign(b.dy);
    const sharedAxis =
      (a.dx !== 0 && b.dx !== 0) ||
      (a.dy !== 0 && b.dy !== 0) ||
      (a.dx === 0 && a.dy === 0) ||
      (b.dx === 0 && b.dy === 0);
    if (
      anchorClose &&
      withinGesture &&
      xSame &&
      ySame &&
      sharedAxis &&
      Math.abs(dx) <= 1 &&
      Math.abs(dy) <= 1
    ) {
      // Keep the initial anchor `a.x, a.y` so repeated merges cannot drift across panes.
      mergedEvent = { kind: "scroll", x: a.x, y: a.y, dx, dy };
    }
  }
  if (!mergedEvent) return null;
  const events = [mergedEvent];
  const mergedSequences = prevMsg.mergedSequences
    ? [...prevMsg.mergedSequences, prevMsg.sequence]
    : [prevMsg.sequence];
  return {
    source: next.source,
    bytes: inputBytes(events) + mergedSequences.length * mergedSequenceOverheadBytes,
    logicalCount: mergedSequences.length + 1,
    value: {
      ...nextMsg,
      events,
      arrivedAt: Math.min(prevMsg.arrivedAt, nextMsg.arrivedAt),
      inputDeadline: Math.min(prevMsg.inputDeadline, nextMsg.inputDeadline),
      mergedSequences,
    },
  };
}

function inputFailure(error: unknown): DisplayInputRefusal {
  if (error instanceof ComputerUseBridgeError) {
    if (error.code === "unsupported" || error.code === "incompatible-version") return "unsupported";
    if (error.code === "stale-observation") return "stale";
  }
  return "unavailable";
}
