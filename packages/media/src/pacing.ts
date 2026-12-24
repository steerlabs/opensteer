/**
 * Per-(viewer, stream) acknowledgement credit and the skip-to-keyframe rule.
 *
 * Every hop keeps the latest picture, never a backlog: a viewer that cannot take a
 * frame now (no credit, or its socket already queues about 250 ms of the stream)
 * skips everything up to the next keyframe. Pure state machine driven by `MediaHub`.
 */

import type { MediaLinkEstimator } from "./rate.js";

export interface ViewerPacingLimits {
  /** Bounds bookkeeping only: credit age and bytes bound latency. */
  readonly maxOutstandingFrames: number;
  readonly maxCreditBytes: number;
  readonly maxCreditAgeCeilingMs: number;
  readonly creditAgeSlackMs: number;
  /** A viewer that makes no delivery progress this long is closed and reconnects. */
  readonly stuckMs: number;
  readonly maxDiscardedFrames: number;
}

export const defaultViewerPacingLimits: ViewerPacingLimits = {
  // A second at 60 fps: a round trip of frames fits on any link the age budget allows.
  maxOutstandingFrames: 60,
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
  readonly key: boolean;
  readonly bytes: number;
  readonly sentAtMs: number;
  /** Earliest time this frame can finish/begin leaving the wire behind a deliverable keyframe. */
  readonly departAtMs: number;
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
  #keyBytesInFlight = 0;
  #keyWireFreeAtMs = -Infinity;
  #waitingForKey = true;
  #stuckSinceMs: number | null = null;
  #keyframeRequestedAtMs = -Infinity;
  #keyframePending = false;
  #lastSentConfigEpoch: number | null = null;
  #lastAdmittedKeyEpoch: number | null = null;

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

  get lastAdmittedKeyEpoch(): number | null {
    return this.#lastAdmittedKeyEpoch;
  }

  markConfigSent(epoch: number): void {
    this.#lastSentConfigEpoch = epoch;
  }

  invalidateToKey(): void {
    this.#waitingForKey = true;
  }

  /** Resubscribing an existing alias resets client decoder config while keeping wire credit. */
  invalidateConfigAndKey(): void {
    this.#waitingForKey = true;
    this.#lastSentConfigEpoch = null;
    this.#lastAdmittedKeyEpoch = null;
  }

  /** A new decode chain still shares the wire with unacknowledged older pictures. */
  onEpochChanged(epoch: number): void {
    this.#waitingForKey = true;
    if (this.#discarded.length > 0) {
      this.#discarded = this.#discarded.filter((d) => d.epoch >= epoch);
    }
  }

  /** The stream was cleared or restarted and its old ACKs may never arrive. */
  resetInFlight(): void {
    this.#clearOutstanding();
    this.#discarded.length = 0;
    this.#stuckSinceMs = null;
    this.#keyframePending = false;
    this.#keyframeRequestedAtMs = -Infinity;
    this.#lastSentConfigEpoch = null;
    this.#lastAdmittedKeyEpoch = null;
  }

  /** True once the viewer has made no delivery progress for `stuckMs`. */
  isStuck(nowMs: number): boolean {
    return this.#stuckSinceMs !== null && nowMs - this.#stuckSinceMs >= this.#limits.stuckMs;
  }

  withinCreditAge(nowMs: number): boolean {
    const oldest = this.#outstanding.values().next().value;
    return !oldest || nowMs - oldest.departAtMs <= this.#creditAgeBudgetMs(nowMs);
  }

  /**
   * Whether to send `frame` to this viewer now. `congested` means its socket already
   * queues about 250 ms of the stream: the viewer then skips to the next keyframe
   * exactly as one out of credit does.
   */
  admit(frame: PacedFrame, nowMs: number, congested: boolean): boolean {
    if (this.#waitingForKey && !frame.key) return false;
    const bandwidth = congested ? null : this.#link.bandwidthBytesPerMs();
    if (congested || !this.#hasCredit(frame.bytes, nowMs, frame.key, bandwidth)) {
      const oldest = this.#outstanding.values().next().value;
      if (oldest) this.#link.stalled(nowMs, oldest.sentAtMs);
      this.#link.noteCreditExhausted(nowMs, congested);
      this.#waitingForKey = true;
      this.#stuckSinceMs ??= nowMs;
      return false;
    }
    this.#waitingForKey = false;
    this.#keyframePending = false;
    this.#stuckSinceMs = null;
    const budgetMs = this.#creditAgeBudgetMs(nowMs);
    let departAtMs = nowMs;
    if (frame.key) {
      if (
        bandwidth !== null &&
        bandwidth > 0 &&
        this.#keyBytesInFlight + frame.bytes <= bandwidth * budgetMs
      ) {
        departAtMs = Math.min(
          nowMs + budgetMs,
          Math.max(nowMs, this.#keyWireFreeAtMs) + Math.ceil(frame.bytes / bandwidth),
        );
        this.#keyWireFreeAtMs = departAtMs;
      }
    } else if (this.#keyWireFreeAtMs > nowMs) {
      departAtMs = this.#keyWireFreeAtMs;
    }
    this.#outstanding.set(frameKey(frame.epoch, frame.sequence), {
      epoch: frame.epoch,
      sequence: frame.sequence,
      key: frame.key,
      bytes: frame.bytes,
      sentAtMs: nowMs,
      departAtMs,
    });
    this.#bytesInFlight += frame.bytes;
    if (frame.key) {
      this.#keyBytesInFlight += frame.bytes;
      this.#lastAdmittedKeyEpoch = frame.epoch;
    }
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
    this.#clearOutstanding();
    return { accepted: true, overflowed: false };
  }

  #clearOutstanding(): void {
    this.#outstanding.clear();
    this.#link.forgetStream(this.#stream);
    this.#bytesInFlight = 0;
    this.#keyBytesInFlight = 0;
    this.#keyWireFreeAtMs = -Infinity;
    this.#waitingForKey = true;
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
        this.#release(entry);
        progressed = true;
      }
    }
    if (progressed) {
      // Partial ACK progress while still waiting for a key with older frames in flight
      // must re-arm the stuck timer instead of clearing it permanently.
      this.#stuckSinceMs = this.#outstanding.size > 0 && this.#waitingForKey ? nowMs : null;
    }
    return progressed;
  }

  /** Only a broken decode chain needs credit-age checks. A static delivered key can sit idle. */
  nextSweepAt(nowMs: number): number {
    const closeAt =
      this.#stuckSinceMs === null ? Infinity : this.#stuckSinceMs + this.#limits.stuckMs;
    if (!this.#waitingForKey) return closeAt;
    const oldest = this.#outstanding.values().next().value;
    if (!oldest) return closeAt;
    // Age is a strict > comparison. Once aged, wait for the estimator's next eligible cut.
    const agedAt = Math.floor(oldest.departAtMs + this.#creditAgeBudgetMs(nowMs)) + 1;
    if (nowMs < agedAt || this.#stuckSinceMs === null) return Math.min(closeAt, agedAt);
    return Math.min(closeAt, this.#link.nextStallAt(this.#link.baseRttMs(nowMs), oldest.sentAtMs));
  }

  /** Deadline sweep: a drained, uncongested viewer is not stuck; aged credit cuts the link. */
  sweep(nowMs: number, congested: boolean): void {
    if (this.#outstanding.size === 0 && !congested) {
      this.#stuckSinceMs = null;
      return;
    }
    if (this.#waitingForKey && !this.withinCreditAge(nowMs)) {
      const oldest = this.#outstanding.values().next().value;
      if (oldest) {
        this.#link.stalled(nowMs, oldest.sentAtMs);
        this.#stuckSinceMs ??= nowMs;
      }
    }
  }

  /** How long the oldest frame may wait for its ACK: the path's round trip and a short queue. */
  #creditAgeBudgetMs(nowMs: number): number {
    return Math.min(
      this.#limits.maxCreditAgeCeilingMs,
      this.#link.baseRttMs(nowMs) + this.#limits.creditAgeSlackMs,
    );
  }

  /**
   * Frames go out while the oldest is within its age budget and their bytes fit what the
   * link carries. Keyframe bytes the measured link delivers within that budget are not
   * charged to the frames after them, and a keyframe, which replaces the chain, may overdraw
   * the credit once: a keyframe larger than the credit then never forces the skip that would
   * ask for another, while one the link cannot carry in time still counts in full.
   */
  #hasCredit(bytes: number, nowMs: number, key: boolean, bandwidth: number | null): boolean {
    const oldest = this.#outstanding.values().next().value;
    if (!oldest) return true;
    if (this.#outstanding.size >= this.#limits.maxOutstandingFrames) return false;
    const budgetMs = this.#creditAgeBudgetMs(nowMs);
    if (nowMs - oldest.departAtMs > budgetMs) return false;
    const creditBytes = this.#link.creditBytes(nowMs, this.#limits.maxCreditBytes, bandwidth);
    // Until delivery is measured, keep startup delta admission continuous across the
    // initial credit boundary without letting an oversized opening IDR fund an unbounded
    // burst on slow links: a fast LAN RTT gets the full window, while unproven non-LAN
    // links reserve a small bounded 32 KiB delta allowance behind the single opening key.
    if (bandwidth === null) {
      if (key) return this.#bytesInFlight < creditBytes;
      if (oldest.key && this.#keyBytesInFlight === oldest.bytes) {
        const startupDeltaAllowance = Math.min(creditBytes, 32 * 1024);
        const oversizedOnLan = oldest.bytes >= creditBytes && this.#link.hasLanRtt(nowMs);
        const effectiveKeyBytes = oversizedOnLan
          ? 0
          : Math.min(oldest.bytes, Math.max(0, creditBytes - startupDeltaAllowance));
        const deltaBytesInFlight = this.#bytesInFlight - oldest.bytes;
        return effectiveKeyBytes + deltaBytesInFlight + bytes <= creditBytes;
      }
      return this.#bytesInFlight + bytes <= creditBytes;
    }
    const charged =
      this.#keyBytesInFlight <= bandwidth * budgetMs
        ? this.#bytesInFlight - this.#keyBytesInFlight
        : this.#bytesInFlight;
    return charged + (key ? 0 : bytes) <= creditBytes;
  }

  #release(entry: OutstandingFrame): void {
    this.#bytesInFlight = Math.max(0, this.#bytesInFlight - entry.bytes);
    if (entry.key) {
      this.#keyBytesInFlight = Math.max(0, this.#keyBytesInFlight - entry.bytes);
      if (this.#keyBytesInFlight === 0) this.#keyWireFreeAtMs = -Infinity;
    }
  }
}
