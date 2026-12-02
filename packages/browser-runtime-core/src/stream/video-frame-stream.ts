import type { BrowserBinaryFrameHeader } from "@opensteer/protocol/browser";
import type { BrowserFrame } from "./frame.js";

const maxQueuedVideoFrames = 16;
const maxQueuedVideoBytes = 4 * 1_024 * 1_024;

export interface VideoFrameStreamOptions {
  readonly sendFrame: (frame: BrowserFrame) => Promise<void>;
  readonly onNeedKeyframe?: () => void;
  readonly maxQueuedFrames?: number;
  readonly maxQueuedBytes?: number;
}

export interface VideoChunkEnvelopeInput {
  readonly encoderGeneration: number;
  readonly key: boolean;
  readonly data: Buffer;
  readonly makeHeader: (generation: number, seq: number) => BrowserBinaryFrameHeader;
}

/**
 * Ordered per-surface frame pump for H.264 video mode.
 *
 * Unlike `LatestFrameStream` (which overwrites older JPEGs), H.264 delta chunks
 * depend on every preceding frame in their GOP and MUST be delivered in order.
 * Both H.264 access units and JPEG settle/periodic stills travel through this
 * single FIFO so `frameId` wire ordering is never inverted.
 *
 * Generation invariant: every IDR (`key: true`) opens a new monotonic wire
 * `generation` starting at `seq = 1`. Any queue overflow or transport send
 * error drops the remainder of the current GOP, enters `awaitingKey`, and
 * triggers `onNeedKeyframe()` so the next IDR opens `generation + 1, seq = 1`.
 */
export class VideoFrameStream {
  readonly #sendFrame: (frame: BrowserFrame) => Promise<void>;
  readonly #onNeedKeyframe: (() => void) | undefined;
  readonly #maxQueuedFrames: number;
  readonly #maxQueuedBytes: number;
  readonly #queue: BrowserFrame[] = [];
  #queuedBytes = 0;
  #sending = false;
  #closed = false;
  #wireGeneration = 0;
  #seq = 0;
  #lastEncoderGeneration: number | null = null;
  #awaitingKey = true;

  constructor(options: VideoFrameStreamOptions) {
    this.#sendFrame = options.sendFrame;
    this.#onNeedKeyframe = options.onNeedKeyframe;
    this.#maxQueuedFrames = options.maxQueuedFrames ?? maxQueuedVideoFrames;
    this.#maxQueuedBytes = options.maxQueuedBytes ?? maxQueuedVideoBytes;
  }

  /** Resets stream state across video stop/restart so the next GOP starts at a fresh generation. */
  reset(): void {
    this.#queue.length = 0;
    this.#queuedBytes = 0;
    this.#lastEncoderGeneration = null;
    this.#awaitingKey = true;
  }

  close(): void {
    this.#closed = true;
    this.#queue.length = 0;
    this.#queuedBytes = 0;
    this.#awaitingKey = true;
  }

  /**
   * Admits one H.264 Annex-B access unit into the ordered FIFO.
   * Returns true if queued for transmission, false if dropped while awaiting an IDR.
   */
  enqueueVideo(input: VideoChunkEnvelopeInput): boolean {
    if (this.#closed) return false;
    const encoderChanged =
      this.#lastEncoderGeneration !== null &&
      input.encoderGeneration !== this.#lastEncoderGeneration;
    if (encoderChanged && !input.key) {
      this.#dropCurrentGop();
      return false;
    }
    if (!input.key && this.#awaitingKey) {
      return false;
    }
    if (input.key) {
      // A fresh IDR supersedes any queued frames from an older GOP if the queue is saturated.
      if (
        this.#queue.length >= this.#maxQueuedFrames ||
        this.#queuedBytes + input.data.byteLength > this.#maxQueuedBytes
      ) {
        this.#dropQueuedVideoFrames();
      }
      if (input.data.byteLength > this.#maxQueuedBytes && this.#queue.length > 0) {
        this.#dropQueuedVideoFrames();
      }
      this.#wireGeneration += 1;
      this.#seq = 1;
      this.#lastEncoderGeneration = input.encoderGeneration;
      this.#awaitingKey = false;
    } else {
      if (
        this.#queue.length >= this.#maxQueuedFrames ||
        this.#queuedBytes + input.data.byteLength > this.#maxQueuedBytes
      ) {
        this.#dropCurrentGop();
        return false;
      }
      this.#seq += 1;
    }
    const header = input.makeHeader(this.#wireGeneration, this.#seq);
    this.#queue.push({ data: input.data, header });
    this.#queuedBytes += input.data.byteLength;
    this.#pump();
    return true;
  }

  /**
   * Enqueues a JPEG settle/periodic still in exact wire order behind any prior H.264 chunks.
   * Coalesces with an immediately-trailing queued JPEG still without overtaking H.264 chunks.
   */
  enqueueStill(frame: BrowserFrame): void {
    if (this.#closed) return;
    const last = this.#queue.at(-1);
    if (last && last.header.encoding !== "h264") {
      this.#queuedBytes -= last.data.byteLength;
      this.#queue[this.#queue.length - 1] = frame;
      this.#queuedBytes += frame.data.byteLength;
    } else {
      this.#queue.push(frame);
      this.#queuedBytes += frame.data.byteLength;
    }
    this.#pump();
  }

  #dropQueuedVideoFrames(): void {
    let write = 0;
    let remainingBytes = 0;
    for (const item of this.#queue) {
      if (item.header.encoding !== "h264") {
        this.#queue[write++] = item;
        remainingBytes += item.data.byteLength;
      }
    }
    this.#queue.length = write;
    this.#queuedBytes = remainingBytes;
  }

  #dropCurrentGop(): void {
    this.#dropQueuedVideoFrames();
    const shouldRequest = !this.#awaitingKey;
    this.#awaitingKey = true;
    if (shouldRequest) this.#onNeedKeyframe?.();
  }

  #pump(): void {
    if (this.#sending || this.#closed || this.#queue.length === 0) return;
    this.#sending = true;
    void (async () => {
      try {
        while (!this.#closed && this.#queue.length > 0) {
          const next = this.#queue.shift()!;
          this.#queuedBytes -= next.data.byteLength;
          try {
            await this.#sendFrame(next);
          } catch {
            if (next.header.encoding === "h264") {
              this.#dropCurrentGop();
            }
          }
        }
      } finally {
        this.#sending = false;
        if (!this.#closed && this.#queue.length > 0) this.#pump();
      }
    })();
  }
}
