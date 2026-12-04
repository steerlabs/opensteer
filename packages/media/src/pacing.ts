/**
 * Per-(viewer, stream) delivery cursor, credit window, replay drainer, and
 * slow-viewer IDR skip policy.
 *
 * Pure state machine with zero socket dependencies — driven by `MediaHub`.
 */

import type { MediaLinkEstimator } from "./rate.js";
import type { CachedMediaFrame, MediaGopRing } from "./ring.js";

export interface ViewerPacingLimits {
  readonly maxOutstandingFrames: number;
  readonly maxCreditBytes: number;
  readonly maxCreditAgeCeilingMs: number;
  readonly creditAgeSlackMs: number;
  readonly replayBudgetMs: number;
  readonly deliveryEstimateLifetimeMs: number;
  readonly unmeasuredReplayBytes: number;
  readonly slowViewerCloseMs: number;
  readonly maxDiscardedFrames: number;
}

export const defaultViewerPacingLimits: ViewerPacingLimits = {
  maxOutstandingFrames: 6,
  maxCreditBytes: 1_048_576,
  maxCreditAgeCeilingMs: 1_500,
  creditAgeSlackMs: 250,
  replayBudgetMs: 1_500,
  deliveryEstimateLifetimeMs: 30_000,
  unmeasuredReplayBytes: 512 * 1_024,
  slowViewerCloseMs: 15_000,
  maxDiscardedFrames: 640,
};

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
  #replayEpoch: number | null = null;
  #replayNextSeq: number | null = null;
  #replayThrough: number | null = null;
  #slowSinceMs: number | null = null;
  #keyframeRequestedAtMs = -Infinity;
  #keyframePending = false;
  #recoverySample: { readonly bytes: number; readonly sentAtMs: number } | null = null;
  #deliveryEstimate: { readonly bytesPerMs: number; readonly measuredAtMs: number } | null = null;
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

  get replaying(): boolean {
    return this.#replayEpoch !== null && this.#replayNextSeq !== null;
  }

  get replayThrough(): number | null {
    return this.#replayThrough;
  }

  get outstandingCount(): number {
    return this.#outstanding.size;
  }

  get bytesInFlight(): number {
    return this.#bytesInFlight;
  }

  get slowSinceMs(): number | null {
    return this.#slowSinceMs;
  }

  get keyframePending(): boolean {
    return this.#keyframePending;
  }

  get lastSentConfigEpoch(): number | null {
    return this.#lastSentConfigEpoch;
  }

  markConfigSent(epoch: number): void {
    this.#lastSentConfigEpoch = epoch;
  }

  /** Marks this viewer as needing a fresh keyframe (e.g., on ring clear). */
  invalidateToKey(): void {
    this.#clearReplay();
    this.#waitingForKey = true;
  }

  /**
   * Clears obsolete credit/discard entries from strictly older epochs when a producer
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
    if (this.#replayEpoch !== null && this.#replayEpoch < epoch) {
      this.#clearReplay();
    }
  }

  /** True if the viewer has been continuously stalled longer than `slowViewerCloseMs`. */
  isPersistentlySlow(nowMs: number): boolean {
    return (
      this.#slowSinceMs !== null && nowMs - this.#slowSinceMs >= this.#limits.slowViewerCloseMs
    );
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

  hasCredit(
    bytes: number,
    nowMs: number,
    options: { replay?: boolean; key?: boolean } = {},
  ): boolean {
    const { replay = false, key = false } = options;
    const creditBytes = this.#link.creditBytes(nowMs, this.#limits.maxCreditBytes);
    const frameWindowOk =
      replay ||
      (this.#outstanding.size < this.#limits.maxOutstandingFrames && this.withinCreditAge(nowMs));
    const byteWindowOk =
      this.#outstanding.size === 0 || key || this.#bytesInFlight + bytes <= creditBytes;
    return frameWindowOk && byteWindowOk;
  }

  /**
   * Attempts to begin replay or delta-resume from `ring`.
   * Returns descriptors of control records + frames to transmit immediately.
   */
  beginFromRing(
    ring: MediaGopRing,
    nowMs: number,
    have?: { readonly epoch: number; readonly sequence: number; readonly instanceId?: string },
    currentInstanceId?: string,
  ): {
    readonly started: boolean;
    readonly caughtUp: boolean;
    readonly configRecord: Uint8Array | null;
    readonly replayThrough: { readonly epoch: number; readonly sequence: number } | null;
    readonly frames: CachedMediaFrame[];
  } {
    const plan = ring.planResume(have, currentInstanceId);
    if (plan.kind === "empty") {
      return {
        started: false,
        caughtUp: false,
        configRecord: null,
        replayThrough: null,
        frames: [],
      };
    }

    if (plan.kind === "delta") {
      this.#recoverySample = null;
      this.#keyframePending = false;
      this.#waitingForKey = false;
      this.#slowSinceMs = null;
      // Viewer already holds this epoch's CONFIG; mark it sent so the first live
      // frame does not re-emit CONFIG and force a needless keyframe round-trip.
      if (ring.configEpoch !== null) {
        this.#lastSentConfigEpoch = ring.configEpoch;
      } else if (have !== undefined) {
        this.#lastSentConfigEpoch = have.epoch;
      }
      if (plan.caughtUp) {
        this.#clearReplay();
        return {
          started: true,
          caughtUp: true,
          configRecord: null,
          replayThrough: null,
          frames: [],
        };
      }
      const startFrame = ring.frameAt(plan.startIndex);
      if (!startFrame) {
        this.#clearReplay();
        return {
          started: true,
          caughtUp: true,
          configRecord: null,
          replayThrough: null,
          frames: [],
        };
      }
      this.#replayEpoch = startFrame.epoch;
      this.#replayNextSeq = startFrame.sequence;
      this.#replayThrough = ring.last()!.sequence;
      const frames = this.drainReplay(ring, nowMs);
      return {
        started: true,
        caughtUp: false,
        configRecord: null,
        replayThrough: null,
        frames,
      };
    }

    // Full GOP replay: check delivery budget so slow links request a fresh IDR instead of replaying megabytes.
    const estimate = this.#deliveryEstimate;
    const fresh =
      estimate !== null && nowMs - estimate.measuredAtMs < this.#limits.deliveryEstimateLifetimeMs;
    const budget = fresh
      ? estimate.bytesPerMs * this.#limits.replayBudgetMs
      : this.#limits.unmeasuredReplayBytes;
    if (ring.length > 1 && plan.totalBytes > budget) {
      this.#slowSinceMs ??= nowMs;
      return {
        started: false,
        caughtUp: false,
        configRecord: null,
        replayThrough: null,
        frames: [],
      };
    }

    const first = ring.frameAt(0);
    if (!first) {
      return {
        started: false,
        caughtUp: false,
        configRecord: null,
        replayThrough: null,
        frames: [],
      };
    }

    this.#recoverySample = null;
    this.#replayEpoch = plan.epoch;
    this.#replayNextSeq = first.sequence;
    this.#replayThrough = plan.replayThrough;
    this.#keyframePending = false;
    this.#waitingForKey = false;
    const configRecord =
      plan.configRecord !== null && this.#lastSentConfigEpoch !== plan.epoch
        ? plan.configRecord
        : null;
    if (configRecord) this.#lastSentConfigEpoch = plan.epoch;
    const frames = this.drainReplay(ring, nowMs);
    return {
      started: true,
      caughtUp: false,
      configRecord,
      replayThrough: { epoch: plan.epoch, sequence: plan.replayThrough },
      frames,
    };
  }

  /**
   * Drains as many cached frames from `ring` as current credit permits.
   * Tracks cursor by `(epoch, sequence)` and exits replay mode as soon as the
   * ring tail is reached — never keeping replay mode pinned waiting for ACKs.
   */
  drainReplay(ring: MediaGopRing, nowMs: number): CachedMediaFrame[] {
    if (this.#replayEpoch === null || this.#replayNextSeq === null) return [];
    const first = ring.frameAt(0);
    if (!first || first.epoch !== this.#replayEpoch) {
      this.#clearReplay();
      return [];
    }

    let startIndex = 0;
    if (first.sequence < this.#replayNextSeq) {
      startIndex = ring.length;
      for (let i = 0; i < ring.length; i += 1) {
        if (ring.frameAt(i)!.sequence >= this.#replayNextSeq) {
          startIndex = i;
          break;
        }
      }
    }

    const out: CachedMediaFrame[] = [];
    for (let i = startIndex; i < ring.length; i += 1) {
      const frame = ring.frameAt(i)!;
      const inReplay = this.#replayThrough !== null && frame.sequence <= this.#replayThrough;
      if (!this.hasCredit(frame.bytes.byteLength, nowMs, { replay: inReplay, key: frame.key })) {
        this.#slowSinceMs ??= nowMs;
        return out;
      }
      this.#recordSent(frame, nowMs);
      out.push(frame);
      this.#replayNextSeq = frame.sequence + 1;
      this.#slowSinceMs = null;
    }

    // Reached the ring tail: exit replay mode immediately regardless of outstanding ACKs.
    this.#clearReplay();
    return out;
  }

  /**
   * Decides how to handle one live incoming frame for this viewer.
   * Either returns frames to send (via live push or replay drain) or skips to next key.
   */
  onLiveFrame(
    frame: CachedMediaFrame,
    ring: MediaGopRing,
    nowMs: number,
  ): {
    readonly frames: CachedMediaFrame[];
    readonly stalled: boolean;
    readonly needsRefresh: boolean;
  } {
    // A fresh keyframe resets the ring to a new GOP — immediately leave replay mode
    // and deliver the IDR directly on the live path.
    if (frame.key && this.replaying) {
      this.#clearReplay();
    }
    if (this.replaying) {
      return { frames: this.drainReplay(ring, nowMs), stalled: false, needsRefresh: false };
    }
    if (this.#waitingForKey && !frame.key) {
      return { frames: [], stalled: false, needsRefresh: false };
    }
    if (!this.hasCredit(frame.bytes.byteLength, nowMs, { replay: false, key: frame.key })) {
      const oldest = this.#outstanding.values().next().value;
      if (oldest) this.#link.stalled(nowMs, oldest.sentAtMs);
      this.#skipToKey(nowMs);
      return {
        frames: [],
        stalled: true,
        needsRefresh: ring.length === 0,
      };
    }
    if (this.#waitingForKey) {
      this.#keyframePending = false;
      this.#recoverySample = null;
    }
    this.#waitingForKey = false;
    this.#slowSinceMs = null;
    this.#recordSent(frame, nowMs);
    return { frames: [frame], stalled: false, needsRefresh: false };
  }

  /** Handles viewer `KEYREQ` reset (decoder lost state). Returns false if reset queue overflowed. */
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
    this.#recoverySample = null;
    this.#clearReplay();
    this.#waitingForKey = true;
    return { accepted: true, overflowed: false };
  }

  /**
   * Handles viewer cumulative `ACK(epoch, sequence)`.
   * Drains discarded entries up to `(epoch, sequence)` AND cumulatively clears
   * outstanding frames up to `(epoch, sequence)` without swallowing replay ACKs.
   */
  onAck(
    epoch: number,
    sequence: number,
    ring: MediaGopRing,
    nowMs: number,
  ): {
    readonly configRecord: Uint8Array | null;
    readonly replayThrough: { readonly epoch: number; readonly sequence: number } | null;
    readonly frames: CachedMediaFrame[];
    readonly needsRefresh: boolean;
  } {
    let progressed = false;

    if (this.#discarded.length > 0) {
      const before = this.#discarded.length;
      this.#discarded = this.#discarded.filter(
        (d) => compareEpochSeq(d.epoch, d.sequence, epoch, sequence) > 0,
      );
      if (this.#discarded.length < before) {
        progressed = true;
      }
    }

    const exactKey = frameKey(epoch, sequence);
    if (this.#outstanding.has(exactKey)) {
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

    if (!progressed) {
      return { configRecord: null, replayThrough: null, frames: [], needsRefresh: false };
    }

    this.#slowSinceMs = null;

    if (this.#waitingForKey && !this.#keyframePending && this.#outstanding.size === 0) {
      const sample = this.#recoverySample;
      this.#recoverySample = null;
      if (sample && nowMs > sample.sentAtMs) {
        this.#deliveryEstimate = {
          bytesPerMs: sample.bytes / (nowMs - sample.sentAtMs),
          measuredAtMs: nowMs,
        };
      }
      const res = this.beginFromRing(ring, nowMs);
      return {
        configRecord: res.configRecord,
        replayThrough: res.replayThrough,
        frames: res.frames,
        needsRefresh: !res.started,
      };
    }

    const frames = this.replaying ? this.drainReplay(ring, nowMs) : [];
    return { configRecord: null, replayThrough: null, frames, needsRefresh: false };
  }

  /** Periodic sweep hook: detects waiting-viewer credit-age stalls. */
  sweep(nowMs: number): void {
    if (this.#waitingForKey && !this.withinCreditAge(nowMs)) {
      const oldest = this.#outstanding.values().next().value;
      if (oldest) this.#link.stalled(nowMs, oldest.sentAtMs);
    }
  }

  #clearReplay(): void {
    this.#replayEpoch = null;
    this.#replayNextSeq = null;
    this.#replayThrough = null;
  }

  #recordSent(frame: CachedMediaFrame, nowMs: number): void {
    this.#outstanding.set(frameKey(frame.epoch, frame.sequence), {
      epoch: frame.epoch,
      sequence: frame.sequence,
      bytes: frame.bytes.byteLength,
      sentAtMs: nowMs,
    });
    this.#bytesInFlight += frame.bytes.byteLength;
    this.#link.sent(this.#stream, frame.sequence, frame.bytes.byteLength, nowMs, frame.epoch);
  }

  #skipToKey(nowMs: number): void {
    const oldest = this.#outstanding.values().next().value;
    if (!this.#recoverySample && oldest) {
      this.#recoverySample = { bytes: this.#bytesInFlight, sentAtMs: oldest.sentAtMs };
    }
    this.#clearReplay();
    this.#waitingForKey = true;
    this.#slowSinceMs ??= nowMs;
  }
}
