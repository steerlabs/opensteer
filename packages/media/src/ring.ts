/**
 * Bounded per-stream GOP replay ring holding raw, verbatim wire buffers.
 *
 * - Stores exact received `CONFIG`, `POSTER`, and `FRAME` wire buffers (zero copy).
 * - Automatically starts a fresh GOP on every `KEY` frame (and for JPEG streams,
 *   where every frame is a keyframe, naturally retains depth 1).
 * - Supports delta resume when a reconnecting viewer already holds `(epoch, seq)`
 *   inside the live GOP, avoiding unnecessary IDR bursts.
 */

import { isKeyFrame, type MediaFrameHeader } from "./wire.js";

export const MEDIA_GOP_RING_MAX_BYTES = 4 * 1_024 * 1_024;
export const MEDIA_GOP_RING_MAX_FRAMES = 600;

export interface CachedMediaFrame {
  readonly epoch: number;
  readonly sequence: number;
  readonly keySequence: number;
  readonly key: boolean;
  readonly bytes: Uint8Array;
}

export type ResumePlan =
  | { readonly kind: "empty" }
  | {
      /** Viewer is already at or inside the current GOP — send delta frames only (no REPLAY_THROUGH). */
      readonly kind: "delta";
      readonly startIndex: number;
      readonly caughtUp: boolean;
    }
  | {
      /** Replay from IDR through `replayThrough` so viewer paints immediately on catch-up. */
      readonly kind: "full";
      readonly configRecord: Uint8Array | null;
      readonly epoch: number;
      readonly replayThrough: number;
      readonly totalBytes: number;
    };

export class MediaGopRing {
  readonly #maxBytes: number;
  readonly #maxFrames: number;
  #configEpoch: number | null = null;
  #configRecord: Uint8Array | null = null;
  #posterRecord: Uint8Array | null = null;
  #frames: CachedMediaFrame[] = [];
  #bytes = 0;

  constructor(maxBytes = MEDIA_GOP_RING_MAX_BYTES, maxFrames = MEDIA_GOP_RING_MAX_FRAMES) {
    this.#maxBytes = maxBytes;
    this.#maxFrames = maxFrames;
  }

  get configRecord(): Uint8Array | null {
    return this.#configRecord;
  }

  get configEpoch(): number | null {
    return this.#configEpoch;
  }

  get posterRecord(): Uint8Array | null {
    return this.#posterRecord;
  }

  get length(): number {
    return this.#frames.length;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get deltaBytes(): number {
    return this.#bytes - (this.#frames[0]?.bytes.byteLength ?? 0);
  }

  frameAt(index: number): CachedMediaFrame | undefined {
    return this.#frames[index];
  }

  last(): CachedMediaFrame | undefined {
    return this.#frames[this.#frames.length - 1];
  }

  setConfig(epoch: number, record: Uint8Array): void {
    if (this.#configEpoch !== epoch) {
      this.clearFrames();
    }
    this.#configEpoch = epoch;
    this.#configRecord = record;
  }

  setPoster(record: Uint8Array): void {
    this.#posterRecord = record;
  }

  /**
   * Appends a frame buffer to the ring.
   * Returns `{ overflowed: true }` if the current GOP exceeded limits and was cleared.
   */
  push(header: MediaFrameHeader, recordBytes: Uint8Array): { readonly overflowed: boolean } {
    const key = isKeyFrame(header);
    if (key) {
      this.#frames = [];
      this.#bytes = 0;
    } else if (this.#frames.length === 0) {
      // Cannot cache a delta without its preceding IDR in the ring.
      return { overflowed: false };
    } else {
      const first = this.#frames[0]!;
      if (first.epoch !== header.epoch || first.sequence !== header.keySequence) {
        return { overflowed: false };
      }
    }

    if (
      recordBytes.byteLength > this.#maxBytes ||
      this.#bytes + recordBytes.byteLength > this.#maxBytes ||
      this.#frames.length >= this.#maxFrames
    ) {
      this.clearFrames();
      return { overflowed: true };
    }

    this.#frames.push({
      epoch: header.epoch,
      sequence: header.sequence,
      keySequence: header.keySequence,
      key,
      bytes: recordBytes,
    });
    this.#bytes += recordBytes.byteLength;
    return { overflowed: false };
  }

  /**
   * Computes how a newly subscribing or reconnecting viewer should catch up.
   * When `currentInstanceId` is provided, delta resume is permitted ONLY when
   * `have.instanceId === currentInstanceId` so restarted streams never resume
   * deltas from an unrelated encoder session.
   */
  planResume(
    have?: { readonly epoch: number; readonly sequence: number; readonly instanceId?: string },
    currentInstanceId?: string,
  ): ResumePlan {
    const last = this.last();
    if (!last) return { kind: "empty" };

    const instanceMatches =
      currentInstanceId === undefined || have?.instanceId === currentInstanceId;
    if (have && instanceMatches && have.epoch === last.epoch) {
      if (have.sequence === last.sequence) {
        return { kind: "delta", startIndex: this.#frames.length, caughtUp: true };
      }
      const first = this.#frames[0]!;
      if (have.sequence >= first.sequence && have.sequence < last.sequence) {
        const idx = this.#frames.findIndex((f) => f.sequence === have.sequence);
        if (idx !== -1) {
          return { kind: "delta", startIndex: idx + 1, caughtUp: false };
        }
      }
    }

    return {
      kind: "full",
      configRecord: this.#configEpoch === last.epoch ? this.#configRecord : null,
      epoch: last.epoch,
      replayThrough: last.sequence,
      totalBytes: this.#bytes,
    };
  }

  clearFrames(): void {
    this.#frames = [];
    this.#bytes = 0;
  }

  clearAll(): void {
    this.clearFrames();
    this.#configEpoch = null;
    this.#configRecord = null;
    this.#posterRecord = null;
  }
}
