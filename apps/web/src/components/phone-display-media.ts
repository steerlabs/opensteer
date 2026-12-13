import { computerDisplayTargetKey } from "@opensteer/client/integrations";
import { normalizeH264ZeroReorder } from "@opensteer/media";
import { displayViewerCloseCodes, type DisplayViewerFrameHeader } from "@opensteer/protocol";
import type {
  DisplayFrame,
  DisplayLease,
  DisplaySnapshot,
  DisplayStreams,
  ComputerDisplayTarget,
} from "@opensteer/client/integrations";

/** Constrained Baseline at level 3.1, the phone's default 1280-pixel picture. */
const probeCodec = "avc1.42C01F";
const bufferedPictureSettleMs = 250;
const decoderStallMs = 900;
const maxDecodeAgeMs = 1_800;

let decoding: Promise<HardwareAcceleration | null> | null = null;
let decodingAnswer: HardwareAcceleration | null | undefined;

/**
 * Whether this browser decodes the phone's stream, asked once per page before
 * any socket opens: hardware first, for latency and power, else whatever
 * decoder it has. Null means it cannot show the phone at all.
 */
export function phoneDisplayDecoding(): Promise<HardwareAcceleration | null> {
  decoding ??= (async () => {
    if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined")
      return null;
    for (const hardwareAcceleration of ["prefer-hardware", "no-preference"] as const) {
      try {
        const { supported } = await VideoDecoder.isConfigSupported({
          codec: probeCodec,
          hardwareAcceleration,
          optimizeForLatency: true,
        });
        if (supported) return hardwareAcceleration;
      } catch {
        // An unanswerable configuration is an unsupported one.
      }
    }
    return null;
  })().then((answer) => (decodingAnswer = answer));
  return decoding;
}

/** The answer `phoneDisplayDecoding` already has; undefined until it has one. */
export function knownPhoneDisplayDecoding(): HardwareAcceleration | null | undefined {
  return decodingAnswer;
}

/**
 * The phone's H.264 through WebCodecs. Each generation is configured from its
 * keyframe's codec, Annex B in band with no description; deltas wait for
 * their generation's keyframe. Every frame pushed is marked done exactly
 * once and in order: when the decoder takes it off its queue, or when it is
 * dropped unshown. Credit never waits for output, which a decoder may hold
 * back for a reorder window however static the screen.
 *
 * There is no queue bound here. The Host's live credit bounds live frames,
 * and a replay is bounded by bytes; skipping part of a replay of a static
 * screen would wait for a keyframe that never comes.
 */
/** Frame metadata retained after compressed bytes are handed to `VideoDecoder.decode`. */
export type DecodedDisplayFrame = Pick<DisplayFrame, "connection" | "header" | "replayed">;

export class PhoneDisplayDecoder {
  readonly #onPicture: (picture: VideoFrame, frame: DecodedDisplayFrame) => void;
  readonly #onWaiting: () => void;
  readonly #onLost: () => void;
  /** Credit callbacks for frames given to the decoder and not yet off its queue, oldest first. */
  #queued: Array<() => void> = [];
  /**
   * Lightweight frame metadata awaiting output, by the chunk timestamp this decoder gave them:
   * a replay repeats sequences that may still be decoding, so they cannot name frames.
   * Compressed payloads are dropped as soon as `decoder.decode(chunk)` accepts them.
   */
  readonly #pending = new Map<number, DecodedDisplayFrame & { submitted: number }>();
  #lastArrival = 0;
  #lastOutput = 0;
  #progressTimer: ReturnType<typeof setTimeout> | null = null;
  #settleTimer: ReturnType<typeof setTimeout> | null = null;
  #flushed = false;
  #chunks = 0;
  #acceleration: HardwareAcceleration;
  #decoder: VideoDecoder | null = null;
  #codec: string | null = null;
  #generation = 0;
  #connection: number | null = null;
  #waitingForKey = true;
  /** Counts for diagnostics; `configuration` is the newest codec and acceleration. */
  readonly stats = { decoded: 0, dropped: 0, errors: 0, configures: 0, configuration: "" };

  constructor(options: {
    readonly acceleration: HardwareAcceleration;
    /** Owns the picture from here: close it once it is superseded. */
    readonly onPicture: (picture: VideoFrame, frame: DecodedDisplayFrame) => void;
    readonly onWaiting?: () => void;
    /** The decoder failed or a delta arrived after flush. Only a keyframe can resume decoding. */
    readonly onLost?: () => void;
  }) {
    this.#acceleration = options.acceleration;
    this.#onPicture = options.onPicture;
    this.#onWaiting = options.onWaiting ?? (() => undefined);
    this.#onLost = options.onLost ?? (() => undefined);
  }

  /** Frames are being dropped until the next keyframe. */
  get waitingForKey(): boolean {
    return this.#waitingForKey;
  }

  push(frame: DisplayFrame): void {
    const { connection, header, replayed, done } = frame;
    // A new socket may be a new stream: its numbering owes nothing to the last.
    if (connection !== this.#connection) {
      this.reset();
      this.#connection = connection;
    }
    if (header.key) {
      if (
        header.generation !== this.#generation ||
        header.codec !== this.#codec ||
        this.#decoder?.state !== "configured"
      ) {
        if (!header.codec || !this.#configure(header.codec)) {
          this.#drop(done);
          return;
        }
        this.#generation = header.generation;
      }
      this.#flushed = false;
      this.#setWaiting(false);
    } else if (this.#flushed || this.#waitingForKey || header.generation !== this.#generation) {
      this.#drop(done);
      // A quiet screen needs no replay until a delta actually follows the flush.
      if (this.#flushed && !this.#waitingForKey) {
        this.#setWaiting(true);
        this.#onLost();
      }
      return;
    }
    const decoder = this.#decoder;
    if (!decoder) {
      this.#drop(done);
      return;
    }
    const chunk = this.#chunks++;
    try {
      const data = header.key ? normalizeH264ZeroReorder(frame.payload) : frame.payload;
      decoder.decode(
        new EncodedVideoChunk({
          timestamp: chunk,
          type: header.key ? "key" : "delta",
          data,
        }),
      );
      this.#lastArrival = performance.now();
      this.#pending.set(chunk, { connection, header, replayed, submitted: this.#lastArrival });
      this.#queued.push(done);
      this.#watchProgress(decoder);
      this.#scheduleSettleFlush(decoder);
    } catch {
      this.#drop(done);
      this.#failed(decoder);
    }
  }

  // A drained input queue can still hold the screen's last picture in the reorder buffer.
  #scheduleSettleFlush(decoder: VideoDecoder): void {
    if (this.#settleTimer !== null || this.#flushed || !this.#pending.size) return;
    const quietSince = Math.max(this.#lastArrival, this.#lastOutput);
    this.#settleTimer = setTimeout(
      () => {
        this.#settleTimer = null;
        if (decoder !== this.#decoder || !this.#pending.size || decoder.decodeQueueSize > 0) return;
        if (quietSince !== Math.max(this.#lastArrival, this.#lastOutput)) {
          this.#scheduleSettleFlush(decoder);
          return;
        }
        this.#flushed = true;
        const lastChunk = this.#chunks - 1;
        void decoder.flush().catch(() => {
          // A reset aborts the flush and can reuse this decoder for the next connection.
          if (this.#pending.has(lastChunk)) this.#failed(decoder);
        });
      },
      Math.max(0, Math.ceil(quietSince + bufferedPictureSettleMs - performance.now())),
    );
  }

  #cancelSettleTimer(): void {
    if (this.#settleTimer !== null) clearTimeout(this.#settleTimer);
    this.#settleTimer = null;
  }

  // A dequeue releases transport credit, but only output proves picture progress.
  // Bound the oldest outstanding frame even if new input keeps arriving.
  #watchProgress(decoder: VideoDecoder): void {
    if (decoder !== this.#decoder || this.#progressTimer !== null) return;
    const oldest = this.#pending.values().next().value;
    if (!oldest) return;
    const deadline = Math.min(
      oldest.submitted + maxDecodeAgeMs,
      Math.max(oldest.submitted, this.#lastOutput) + decoderStallMs,
    );
    const now = performance.now();
    let delay = deadline - now;
    // A late dequeue can race the watchdog. Give a lone buffered frame its flush first.
    if (delay <= 0 && this.#pending.size === 1 && !this.#flushed && decoder.decodeQueueSize === 0) {
      this.#scheduleSettleFlush(decoder);
      delay = oldest.submitted + maxDecodeAgeMs - now;
    }
    if (delay <= 0) {
      this.#failed(decoder);
      return;
    }
    this.#progressTimer = setTimeout(() => {
      this.#progressTimer = null;
      this.#watchProgress(decoder);
    }, Math.ceil(delay));
  }

  /** Drops everything in flight; the next picture starts at a keyframe. */
  reset(): void {
    if (this.#decoder?.state === "configured") this.#decoder.reset();
    this.#codec = null;
    this.#release();
  }

  close(): void {
    const decoder = this.#decoder;
    this.#decoder = null;
    this.#codec = null;
    if (decoder && decoder.state !== "closed") decoder.close();
    this.#release();
  }

  #configure(codec: string): boolean {
    let decoder = this.#decoder;
    if (!decoder || decoder.state === "closed") {
      const created: VideoDecoder = new VideoDecoder({
        output: (picture) => this.#output(created, picture),
        error: () => this.#failed(created),
      });
      created.addEventListener("dequeue", () => this.#taken(created));
      decoder = created;
      this.#decoder = created;
    }
    try {
      decoder.configure({
        codec,
        hardwareAcceleration: this.#acceleration,
        optimizeForLatency: true,
      });
    } catch {
      this.#failed(decoder);
      return false;
    }
    this.#codec = codec;
    this.stats.configures += 1;
    this.stats.configuration = `${codec} ${this.#acceleration}`;
    return true;
  }

  /** The decoder took frames off its queue: their credit goes back, oldest first. */
  #taken(decoder: VideoDecoder): void {
    if (decoder !== this.#decoder) return;
    while (this.#queued.length > decoder.decodeQueueSize) this.#queued.shift()!();
    if (decoder.decodeQueueSize === 0) this.#scheduleSettleFlush(decoder);
  }

  #output(decoder: VideoDecoder, picture: VideoFrame): void {
    const chunk = picture.timestamp;
    const frame = decoder === this.#decoder ? this.#pending.get(chunk) : undefined;
    if (!frame) {
      picture.close();
      return;
    }
    // Output proves the decoder took this chunk, whenever `dequeue` fires.
    this.#taken(decoder);
    // Output is in decode order: anything earlier that never came out was skipped.
    for (const earlier of this.#pending.keys()) {
      if (earlier >= chunk) break;
      this.#pending.delete(earlier);
    }
    this.#pending.delete(chunk);
    this.#lastOutput = performance.now();
    if (!this.#pending.size) this.#cancelSettleTimer();
    this.stats.decoded += 1;
    this.#onPicture(picture, frame);
  }

  /** The decoder closed itself: what it held is lost, and the next keyframe starts over. */
  #failed(decoder: VideoDecoder): void {
    if (decoder !== this.#decoder) return;
    this.stats.errors += 1;
    this.#decoder = null;
    this.#codec = null;
    if (decoder.state !== "closed") decoder.close();
    // A hardware decoder that fails may fail again; software decodes the same stream.
    if (this.#acceleration === "prefer-hardware") this.#acceleration = "no-preference";
    this.#release();
    this.#onLost();
  }

  #release(): void {
    this.#cancelSettleTimer();
    this.#flushed = false;
    if (this.#progressTimer !== null) clearTimeout(this.#progressTimer);
    this.#progressTimer = null;
    const queued = this.#queued;
    this.#queued = [];
    this.#pending.clear();
    for (const done of queued) this.#drop(done);
    this.#setWaiting(true);
  }

  #drop(done: () => void): void {
    this.stats.dropped += 1;
    done();
  }

  #setWaiting(waiting: boolean): void {
    if (this.#waitingForKey === waiting) return;
    this.#waitingForKey = waiting;
    this.#onWaiting();
  }
}

/** What the canvases of one phone display show. */
export interface PhoneDisplayPictureState {
  /**
   * The shown picture is from a socket before the current one: it stays on
   * screen but takes no input until the current socket draws one.
   */
  readonly stale: boolean;
  /** The picture drawn; null before the first and after protection or an end. */
  readonly shown: {
    readonly generation: number;
    readonly width: number;
    readonly height: number;
  } | null;
  /** The newest geometry generation the current socket has sent frames of. */
  readonly generation: number;
  /** Frames are dropped until a keyframe; the shown picture may lag the phone. */
  readonly waitingForKey: boolean;
}

/**
 * When the picture must leave the screen at once: the phone hid it, the
 * stream stopped, failed or cannot start, the socket closed for good, or the
 * login that admitted it ended. A new generation, a dark screen, a lost decoder
 * or a transient reconnect keeps the last picture, which stays true until
 * something newer decodes.
 */
export function hidesPhoneDisplayPicture({
  connection,
  closeCode,
  display,
}: DisplaySnapshot): boolean {
  return (
    connection === "closed" ||
    closeCode === displayViewerCloseCodes.loginEnded ||
    display?.state === "protected" ||
    display?.state === "screen-off" ||
    display?.state === "stopped" ||
    display?.state === "failed" ||
    display?.state === "unsupported"
  );
}

/**
 * One decoder per phone session, however many views draw it: the newest
 * decoded picture is drawn into every attached canvas on the next animation
 * frame and kept for canvases that attach later. A picture superseded before
 * it was drawn is closed unseen, and a replayed one is never drawn, so a
 * joiner's first picture is the screen as it is now. Only a phone's picture
 * comes this way: a Mac window's is the media plane's (`MediaStreamCanvas`).
 */
type PictureLease = Pick<
  DisplayLease,
  "getSnapshot" | "subscribe" | "onFrame" | "requestKeyframe" | "release"
>;

export class PhoneDisplayPicture {
  readonly #lease: PictureLease;
  readonly #decoder: PhoneDisplayDecoder;
  /** Each view only needs to hear about the first successful draw after attach or clear. */
  readonly #canvases = new Map<
    HTMLCanvasElement,
    { drawn: (() => void) | undefined; painted: boolean }
  >();
  readonly #listeners = new Set<() => void>();
  readonly #unsubscribe: () => void;
  #latest: {
    readonly picture: VideoFrame;
    readonly header: DisplayViewerFrameHeader;
    readonly connection: number;
  } | null = null;
  /** The socket whose pictures are current again after a reconnect. */
  #current: number | null = null;
  #drawRequest: number | null = null;
  #connection: number | null = null;
  #state: PhoneDisplayPictureState = {
    shown: null,
    stale: false,
    generation: 0,
    waitingForKey: true,
  };
  #disposed = false;

  constructor(lease: PictureLease, acceleration: HardwareAcceleration) {
    this.#lease = lease;
    this.#decoder = new PhoneDisplayDecoder({
      acceleration,
      onPicture: (picture, frame) => this.#accept(picture, frame),
      onWaiting: () => this.#update({ waitingForKey: this.#decoder.waitingForKey }),
      // The last picture stays while the Host replays from a keyframe.
      onLost: () => lease.requestKeyframe(),
    });
    const unframe = lease.onFrame((frame) => this.#push(frame));
    const unlisten = lease.subscribe(() => {
      const snapshot = lease.getSnapshot();
      if (hidesPhoneDisplayPicture(snapshot)) this.clear();
      else if (snapshot.connection !== "open" && this.#state.shown) {
        this.#current = null;
        this.#update({ stale: true });
      }
    });
    this.#unsubscribe = () => {
      unframe();
      unlisten();
    };
  }

  get stats(): PhoneDisplayDecoder["stats"] {
    return this.#decoder.stats;
  }

  getSnapshot = (): PhoneDisplayPictureState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Draws into this canvas from now on, starting with the current picture. */
  attach(canvas: HTMLCanvasElement, drawn?: () => void): () => void {
    this.#canvases.set(canvas, { drawn, painted: false });
    if (this.#latest) this.#requestDraw();
    return () => this.#canvases.delete(canvas);
  }

  /**
   * Hands over the newest decoded picture, which the caller must close: the
   * picture can then outlive this decoder and be drawn into a canvas it never knew.
   */
  takePicture(): {
    readonly picture: VideoFrame;
    readonly width: number;
    readonly height: number;
  } | null {
    const latest = this.#latest;
    this.#latest = null;
    return (
      latest && {
        picture: latest.picture,
        width: latest.header.width,
        height: latest.header.height,
      }
    );
  }

  /** Nothing of the phone stays on screen, and nothing in flight is drawn later. */
  clear(): void {
    this.#decoder.reset();
    this.#latest?.picture.close();
    this.#latest = null;
    if (this.#drawRequest !== null) cancelAnimationFrame(this.#drawRequest);
    this.#drawRequest = null;
    for (const [canvas, view] of this.#canvases) {
      view.painted = false;
      canvas.getContext("2d", { alpha: false })?.clearRect(0, 0, canvas.width, canvas.height);
    }
    this.#update({ shown: null, stale: false });
  }

  /**
   * Stops decoding. A Run place's phone picture the conversation still counts keeps its pixels on
   * the canvases (`preservePixels`) until the next decoder draws over them.
   */
  dispose(preservePixels = false): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribe();
    if (preservePixels) {
      if (this.#drawRequest !== null) cancelAnimationFrame(this.#drawRequest);
      this.#drawRequest = null;
      this.#latest?.picture.close();
      this.#latest = null;
      this.#update({ stale: true });
    } else this.clear();
    this.#decoder.close();
    if (!preservePixels) {
      this.#canvases.clear();
      this.#listeners.clear();
    }
    this.#lease.release();
  }

  #push(frame: DisplayFrame): void {
    // Defence in depth: the Host forwards nothing while the phone is hidden.
    if (this.#disposed || hidesPhoneDisplayPicture(this.#lease.getSnapshot())) {
      frame.done();
      return;
    }
    const { generation } = frame.header;
    if (frame.connection !== this.#connection) {
      // The decoder starts over at the new socket's keyframe and drops what the
      // last socket left in flight; the last picture stays until one decodes.
      this.#connection = frame.connection;
      this.#current = frame.connection;
      this.#update({ generation });
    } else if (generation > this.#state.generation) this.#update({ generation });
    this.#decoder.push(frame);
  }

  #accept(picture: VideoFrame, { connection, header, replayed }: DecodedDisplayFrame): void {
    // A replayed frame only builds decoder state for the one the replay ends at.
    if (this.#disposed || replayed) {
      picture.close();
      return;
    }
    this.#latest?.picture.close();
    this.#latest = { picture, header, connection };
    this.#requestDraw();
  }

  #requestDraw(): void {
    this.#drawRequest ??= requestAnimationFrame(() => {
      this.#drawRequest = null;
      this.#draw();
    });
  }

  #draw(): void {
    const latest = this.#latest;
    if (!latest) return;
    const { width, height, generation } = latest.header;
    let painted = false;
    for (const [canvas, view] of this.#canvases) {
      if (!drawPicture(canvas, latest.picture, width, height)) continue;
      painted = true;
      if (!view.painted) {
        view.painted = true;
        view.drawn?.();
      }
    }
    if (!painted && this.#canvases.size) return;
    const shown = this.#state.shown;
    const stale = this.#state.stale && latest.connection !== this.#current;
    if (
      shown?.generation !== generation ||
      shown.width !== width ||
      shown.height !== height ||
      stale !== this.#state.stale
    )
      this.#update({ shown: { generation, width, height }, stale });
  }

  #update(patch: Partial<PhoneDisplayPictureState>): void {
    const next = { ...this.#state, ...patch };
    if (
      next.shown === this.#state.shown &&
      next.stale === this.#state.stale &&
      next.generation === this.#state.generation &&
      next.waitingForKey === this.#state.waitingForKey
    )
      return;
    this.#state = next;
    for (const listener of this.#listeners) listener();
  }
}

/** The header's size is the picture input is normalised to; it draws to exactly that. */
export function drawPicture(
  canvas: HTMLCanvasElement,
  picture: CanvasImageSource,
  width: number,
  height: number,
): boolean {
  const context = canvas.getContext("2d", { alpha: false });
  if (!context || context.isContextLost?.()) return false;
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  context.drawImage(picture, 0, 0, width, height);
  return !context.isContextLost?.();
}

const pictures = new WeakMap<
  DisplayStreams,
  Map<string, { readonly picture: PhoneDisplayPicture; holds: number }>
>();

/**
 * The one picture of a phone session in this client, shared by every view of
 * it; the last view to let go disposes it and its socket hold.
 */
export function retainPhoneDisplayPicture(
  streams: DisplayStreams,
  target: ComputerDisplayTarget,
  acceleration: HardwareAcceleration,
): { readonly picture: PhoneDisplayPicture; readonly release: () => void } {
  let pool = pictures.get(streams);
  if (!pool) {
    pool = new Map();
    pictures.set(streams, pool);
  }
  const key = computerDisplayTargetKey(target);
  let held = pool.get(key);
  if (!held) {
    held = {
      picture: new PhoneDisplayPicture(streams.retain(target), acceleration),
      holds: 0,
    };
    pool.set(key, held);
  }
  const entry = held;
  const shared = pool;
  entry.holds += 1;
  let released = false;
  return {
    picture: entry.picture,
    release: () => {
      if (released) return;
      released = true;
      entry.holds -= 1;
      if (entry.holds > 0) return;
      if (shared.get(key) === entry) shared.delete(key);
      entry.picture.dispose();
    },
  };
}
