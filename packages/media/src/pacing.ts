/**
 * Per-(viewer, stream) acknowledgement credit and the skip-to-keyframe rule.
 *
 * Every hop keeps the latest picture, never a backlog: a viewer that cannot take a
 * frame now (no credit, or its socket already queues about 250 ms of the stream)
 * skips everything up to the next keyframe. Pure state machine driven by `MediaHub`.
 */

import type { MediaLinkEstimator } from "./rate.js";

export interface ViewerPacingLimits {
  readonly maxOutstandingFrames: number;
  readonly maxCreditBytes: number;
  readonly maxCreditAgeCeilingMs: number;
  readonly creditAgeSlackMs: number;
  /** A viewer that makes no delivery progress this long is closed and reconnects. */
  readonly stuckMs: number;
  readonly maxDiscardedFrames: number;
}

export const defaultViewerPacingLimits: ViewerPacingLimits = {
  maxOutstandingFrames: 6,
  maxCreditBytes: 1_048_576,
  maxCreditAgeCeilingMs: 1_500,
  creditAgeSlackMs: 250,
  stuckMs: 15_000,
  maxDiscardedFrames: 640,
};

export interface PacedFrame {
  readonly epoch: number;
  readonly sequence: number;
  readonly key: boolean;
  readonly bytes: number;
}

interface OutstandingFrame {
  readonly epoch: number;
  readonly sequence: number;
  readonly bytes: number;
  readonly sentAtMs: number;
}

interface DiscardedFrame {
  readonly epoch: number;
  readonly sequence: number;
}

function frameKey(epoch: number, sequence: number): bigint {
  return (BigInt(epoch >>> 0) << 32n) | BigInt(sequence >>> 0);
}

function compareEpochSeq(aEpoch: number, aSeq: number, bEpoch: number, bSeq: number): number {
  if (aEpoch !== bEpoch) return aEpoch - bEpoch;
  return aSeq - bSeq;
}

export class ViewerStreamPacer {
  readonly #stream: number;
  readonly #link: MediaLinkEstimator;
  readonly #limits: ViewerPacingLimits;

  readonly #outstanding = new Map<bigint, OutstandingFrame>();
  #discarded: DiscardedFrame[] = [];
  #bytesInFlight = 0;
  #waitingForKey = true;
  #stuckSinceMs: number | null = null;
  #keyframeRequestedAtMs = -Infinity;
  #keyframePending = false;
  #lastSentConfigEpoch: number | null = null;

  constructor(
    stream: number,
    link: MediaLinkEstimator,
    limits: ViewerPacingLimits = defaultViewerPacingLimits,
  ) {
    this.#stream = stream;
    this.#link = link;
    this.#limits = limits;
  }

  get waitingForKey(): boolean {
    return this.#waitingForKey;
  }

  /** Waiting for a keyframe with nothing left in flight: a keyframe sent now is taken at once. */
  get readyForKey(): boolean {
    return this.#waitingForKey && this.#outstanding.size === 0;
  }

  get outstandingCount(): number {
    return this.#outstanding.size;
  }

  get bytesInFlight(): number {
    return this.#bytesInFlight;
  }

  get lastSentConfigEpoch(): number | null {
    return this.#lastSentConfigEpoch;
  }

  markConfigSent(epoch: number): void {
    this.#lastSentConfigEpoch = epoch;
  }

  invalidateToKey(): void {
    this.#waitingForKey = true;
  }

  /**
   * Clears credit and discard entries from strictly older epochs when a producer
   * advances epoch (e.g., resize or encoder restart where sequence restarts at 1).
   */
  onEpochChanged(epoch: number): void {
    let removed = false;
    for (const [key, entry] of this.#outstanding) {
      if (entry.epoch < epoch) {
        this.#outstanding.delete(key);
        this.#bytesInFlight -= entry.bytes;
        removed = true;
      }
    }
    this.#bytesInFlight = Math.max(0, this.#bytesInFlight);
    if (this.#discarded.length > 0) {
      this.#discarded = this.#discarded.filter((d) => d.epoch >= epoch);
    }
    if (removed) {
      this.#link.forgetStream(this.#stream);
    }
  }

  /** True once the viewer has made no delivery progress for `stuckMs`. */
  isStuck(nowMs: number): boolean {
    return this.#stuckSinceMs !== null && nowMs - this.#stuckSinceMs >= this.#limits.stuckMs;
  }

  withinCreditAge(nowMs: number): boolean {
    const oldest = this.#outstanding.values().next().value;
    if (!oldest) return true;
    const budget = Math.min(
      this.#limits.maxCreditAgeCeilingMs,
      this.#link.baseRttMs(nowMs) + this.#limits.creditAgeSlackMs,
    );
    return nowMs - oldest.sentAtMs <= budget;
  }

  /**
   * Whether to send `frame` to this viewer now. `congested` means its socket already
   * queues about 250 ms of the stream: the viewer then skips to the next keyframe
   * exactly as one out of credit does.
   */
  admit(frame: PacedFrame, nowMs: number, congested: boolean): boolean {
    if (this.#waitingForKey && !frame.key) return false;
    if (congested || !this.#hasCredit(frame.bytes, nowMs, frame.key)) {
      const oldest = this.#outstanding.values().next().value;
      if (oldest) this.#link.stalled(nowMs, oldest.sentAtMs);
      this.#waitingForKey = true;
      this.#stuckSinceMs ??= nowMs;
      return false;
    }
    this.#waitingForKey = false;
    this.#keyframePending = false;
    this.#stuckSinceMs = null;
    this.#outstanding.set(frameKey(frame.epoch, frame.sequence), {
      epoch: frame.epoch,
      sequence: frame.sequence,
      bytes: frame.bytes,
      sentAtMs: nowMs,
    });
    this.#bytesInFlight += frame.bytes;
    this.#link.sent(this.#stream, frame.sequence, frame.bytes, nowMs, frame.epoch);
    return true;
  }

  /** Handles viewer `KEYREQ` (its decoder lost state). Returns overflowed if resets never drain. */
  onKeyframeRequest(
    nowMs: number,
    coalesceMs = 300,
    retryMs = 1_500,
  ): { readonly accepted: boolean; readonly overflowed: boolean } {
    const since = nowMs - this.#keyframeRequestedAtMs;
    if (since < (this.#keyframePending ? retryMs : coalesceMs)) {
      return { accepted: false, overflowed: false };
    }
    this.#keyframeRequestedAtMs = nowMs;
    this.#keyframePending = true;
    if (this.#discarded.length + this.#outstanding.size > this.#limits.maxDiscardedFrames) {
      return { accepted: false, overflowed: true };
    }
    for (const entry of this.#outstanding.values()) {
      this.#discarded.push({ epoch: entry.epoch, sequence: entry.sequence });
    }
    this.#outstanding.clear();
    this.#link.forgetStream(this.#stream);
    this.#bytesInFlight = 0;
    this.#waitingForKey = true;
    return { accepted: true, overflowed: false };
  }

  /** Handles a cumulative `ACK(epoch, sequence)`. Returns whether it freed anything. */
  onAck(epoch: number, sequence: number, nowMs: number): boolean {
    let progressed = false;
    if (this.#discarded.length > 0) {
      const before = this.#discarded.length;
      this.#discarded = this.#discarded.filter(
        (d) => compareEpochSeq(d.epoch, d.sequence, epoch, sequence) > 0,
      );
      progressed = this.#discarded.length < before;
    }
    if (this.#outstanding.has(frameKey(epoch, sequence))) {
      this.#link.ack(this.#stream, sequence, nowMs, epoch);
    }
    for (const [key, entry] of this.#outstanding) {
      if (compareEpochSeq(entry.epoch, entry.sequence, epoch, sequence) <= 0) {
        this.#outstanding.delete(key);
        this.#bytesInFlight -= entry.bytes;
        progressed = true;
      }
    }
    this.#bytesInFlight = Math.max(0, this.#bytesInFlight);
    if (progressed) this.#stuckSinceMs = null;
    return progressed;
  }

  /** Periodic sweep: a drained, uncongested viewer is not stuck; aged credit cuts the link. */
  sweep(nowMs: number, congested: boolean): void {
    if (this.#outstanding.size === 0 && !congested) {
      this.#stuckSinceMs = null;
      return;
    }
    if (this.#waitingForKey && !this.withinCreditAge(nowMs)) {
      const oldest = this.#outstanding.values().next().value;
      if (oldest) this.#link.stalled(nowMs, oldest.sentAtMs);
    }
  }

  #hasCredit(bytes: number, nowMs: number, key: boolean): boolean {
    const creditBytes = this.#link.creditBytes(nowMs, this.#limits.maxCreditBytes);
    const frameWindowOk =
      this.#outstanding.size < this.#limits.maxOutstandingFrames && this.withinCreditAge(nowMs);
    const byteWindowOk =
      this.#outstanding.size === 0 || key || this.#bytesInFlight + bytes <= creditBytes;
    return frameWindowOk && byteWindowOk;
  }
}
