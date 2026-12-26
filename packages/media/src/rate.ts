/**
 * Producer rate ladder (`MediaRatePlan` + `MediaUplinkRate`) and Host-side
 * BBR-style viewer link estimator (`MediaLinkEstimator`).
 *
 * Browser and display streams share the same viewer-link congestion policy.
 */

/** Browser RATE reserved for viewerless linger. Keep capture current for an immediate IDR. */
export const MEDIA_BROWSER_WARM_FPS = 1;
export const MEDIA_MIN_BITRATE_BPS = 150_000;
export const MEDIA_MAX_BITRATE_BPS = 20_000_000;
export const MEDIA_INITIAL_BITRATE_BPS = 2_500_000;
/**
 * Maximum cap an idle/app-limited link may probe up to before saturated traffic
 * proves higher capacity (covers up to 3024x1964 Retina @ 60 fps = 17.82 Mbps).
 */
export const MEDIA_UNPROVEN_CEILING_BPS = 18_000_000;
export const MEDIA_CEILING_BPP = 0.15;
export const MEDIA_CADENCE_BPP = 0.05;
export const MEDIA_CADENCES_FPS = [60, 30, 20, 15, 10] as const;

const RESOLUTION_RUNGS = [
  640, 800, 960, 1120, 1280, 1440, 1600, 1920, 2240, 2560, 3200, 3840,
] as const;

const CLEAR_MS = 40;
const INITIAL_CREDIT_BYTES = 128 * 1_024;

export interface RatePlan {
  readonly bitrateBps: number;
  readonly fps: number;
}

interface QueueObservation {
  readonly observedAtMs: number;
  readonly sinceMs: number;
}

function observeQueue(previous: QueueObservation | null, nowMs: number, excessMs: number) {
  return {
    observedAtMs: previous?.observedAtMs ?? nowMs,
    sinceMs: Math.min(previous?.sinceMs ?? nowMs, nowMs - excessMs),
  };
}

/**
 * Producer-side uplink estimator: reacts only to queueing delay beyond the
 * path's baseline RTT (so a fast distant Host keeps full quality).
 */
export class MediaUplinkRate {
  static readonly queueingThresholdMs = 250;
  static readonly reduceIntervalMs = 1_000;
  static readonly recoverAfterMs = 2_000;
  static readonly baselineWindowMs = 10_000;

  #estimate: number | null = null;
  #reducedAtMs = -Infinity;
  #healthySinceMs: number | null = null;
  #queue: QueueObservation | null = null;
  readonly #delays: Array<{ readonly atMs: number; readonly delayMs: number }> = [];

  get estimate(): number | null {
    return this.#estimate;
  }

  acknowledged(delayMs: number, nowMs: number, ceilingBps: number): boolean {
    while (this.#delays[0] && nowMs - this.#delays[0].atMs > MediaUplinkRate.baselineWindowMs) {
      this.#delays.shift();
    }
    const previous = this.#delays.at(-1);
    this.#delays.push({ atMs: nowMs, delayMs });
    let baseline = delayMs;
    for (const sample of this.#delays) {
      if (sample.delayMs < baseline) baseline = sample.delayMs;
    }

    const excess = delayMs - baseline;
    if (excess >= MediaUplinkRate.queueingThresholdMs) {
      this.#healthySinceMs = null;
      if (!previous || nowMs - delayMs - previous.atMs > Math.max(400, 2 * baseline))
        this.#queue = null;
      this.#queue = observeQueue(this.#queue, nowMs, excess);
      if (
        nowMs - delayMs <= this.#queue.observedAtMs ||
        nowMs - this.#queue.sinceMs < Math.max(400, 2 * baseline) ||
        nowMs - this.#reducedAtMs < MediaUplinkRate.reduceIntervalMs
      )
        return false;
      this.#reducedAtMs = nowMs;
      const base = Math.min(ceilingBps, this.#estimate ?? Number.MAX_SAFE_INTEGER);
      const next = Math.max(MEDIA_MIN_BITRATE_BPS, Math.floor(base * 0.75));
      if (next === this.#estimate) return false;
      this.#estimate = next;
      return true;
    }

    this.#queue = null;
    if (this.#estimate === null) return false;
    if (excess >= CLEAR_MS) {
      this.#healthySinceMs = null;
      return false;
    }
    if (this.#healthySinceMs === null) {
      this.#healthySinceMs = nowMs;
      return false;
    }
    if (nowMs - this.#healthySinceMs < MediaUplinkRate.recoverAfterMs) return false;
    this.#healthySinceMs = nowMs;
    const next = Math.floor(this.#estimate * 1.25);
    this.#estimate = next >= ceilingBps ? null : next;
    return true;
  }

  reset(): void {
    this.#estimate = null;
    this.#reducedAtMs = -Infinity;
    this.#healthySinceMs = null;
    this.#queue = null;
    this.#delays.length = 0;
  }
}

export class MediaRatePlan {
  #maxFps: number;
  #linkCapBps: number | null;
  readonly uplink = new MediaUplinkRate();

  constructor(maxFps = 60, linkCapBps: number | null = null) {
    this.#maxFps = Math.max(1, Math.min(60, Math.round(maxFps)));
    this.#linkCapBps = linkCapBps;
  }

  setLimits(maxFps: number, linkCapBps: number | null): void {
    this.#maxFps = Math.max(1, Math.min(60, Math.round(maxFps)));
    this.#linkCapBps = linkCapBps !== null && linkCapBps > 0 ? linkCapBps : null;
  }

  ceilingBps(width: number, height: number): number {
    const pixels = Math.max(1, width * height);
    const sized = Math.floor(pixels * this.#maxFps * MEDIA_CEILING_BPP);
    return Math.max(
      MEDIA_MIN_BITRATE_BPS,
      Math.min(
        Math.max(sized, 1_500_000),
        this.#linkCapBps ?? MEDIA_MAX_BITRATE_BPS,
        MEDIA_MAX_BITRATE_BPS,
      ),
    );
  }

  plan(width: number, height: number): RatePlan {
    const ceiling = this.ceilingBps(width, height);
    const bitrateBps = Math.min(ceiling, this.uplink.estimate ?? Number.MAX_SAFE_INTEGER);
    const pixels = Math.max(1, width * height);
    let fps: number = Math.min(this.#maxFps, MEDIA_CADENCES_FPS[MEDIA_CADENCES_FPS.length - 1]!);
    for (const cadence of MEDIA_CADENCES_FPS) {
      if (cadence <= this.#maxFps && bitrateBps / (pixels * cadence) >= MEDIA_CADENCE_BPP) {
        fps = cadence;
        break;
      }
    }
    return { bitrateBps, fps };
  }

  acknowledged(delayMs: number, nowMs: number, width: number, height: number): boolean {
    return this.uplink.acknowledged(delayMs, nowMs, this.ceilingBps(width, height));
  }
}

function rawLegibleLongSide(
  bitrateBps: number,
  aspectWidth: number,
  aspectHeight: number,
  targetFps: number,
): number {
  const ratio = Math.min(aspectWidth, aspectHeight) / Math.max(aspectWidth, aspectHeight);
  const maxPixels = bitrateBps / (MEDIA_CADENCE_BPP * Math.max(1, targetFps));
  return Math.sqrt(maxPixels / Math.max(0.1, ratio));
}

function snapToRungDown(rawLongSide: number, minLongSide: number, maxLongSide: number): number {
  let snapped = minLongSide;
  for (const rung of RESOLUTION_RUNGS) {
    if (rung <= rawLongSide && rung <= maxLongSide) snapped = Math.max(snapped, rung);
  }
  return Math.max(minLongSide, Math.min(maxLongSide, snapped));
}

/**
 * Computes the largest legible long-side resolution that keeps at least
 * `MEDIA_CADENCE_BPP` at `targetFps` (default `10 fps`) for a given bitrate.
 */
export function legibleLongSide(
  bitrateBps: number | null,
  aspectWidth: number,
  aspectHeight: number,
  minLongSide = 640,
  maxLongSide = 3840,
  targetFps = 10,
): number {
  if (bitrateBps === null || aspectWidth <= 0 || aspectHeight <= 0) return maxLongSide;
  const rawLongSide = rawLegibleLongSide(bitrateBps, aspectWidth, aspectHeight, targetFps);
  // Quantize to multiples of 64 to avoid tiny jitter reconfigures.
  const quantized = Math.floor(rawLongSide / 64) * 64;
  return Math.max(minLongSide, Math.min(maxLongSide, quantized));
}

/**
 * Motion-first resolution ladder that prefers keeping interactive cadence (>= 30 fps,
 * and >= 60 fps before supersampling past `twoXCap`) over holding high-DPI pixels at low fps:
 * 1. When `twoXCap < maxLongSide` (e.g. 3x mobile/foldable displays), only supersample above
 *    `twoXCap` using discrete rungs that sustain 60 fps.
 * 2. If 30 fps fits at or above `oneXFloor`, use discrete rungs up to `twoXCap`.
 * 3. Else if 15 fps fits at `oneXFloor`, hold `oneXFloor` (letting cadence sit at 15-20 fps).
 * 4. Else shrink down to `minLongSide` using the 10 fps legibility target.
 */
export function motionFirstLongSide(
  bitrateBps: number | null,
  aspectWidth: number,
  aspectHeight: number,
  minLongSide: number,
  oneXFloor: number,
  maxLongSide: number,
  twoXCap = maxLongSide,
): number {
  if (bitrateBps === null || aspectWidth <= 0 || aspectHeight <= 0) return maxLongSide;
  const boundedMin = Math.min(minLongSide, maxLongSide);
  const boundedOneX = Math.max(boundedMin, Math.min(maxLongSide, oneXFloor));
  const boundedTwoX = Math.max(boundedOneX, Math.min(maxLongSide, twoXCap));

  if (boundedTwoX < maxLongSide) {
    const raw60 = rawLegibleLongSide(bitrateBps, aspectWidth, aspectHeight, 60);
    if (raw60 >= maxLongSide) return maxLongSide;
    if (raw60 >= boundedTwoX) return snapToRungDown(raw60, boundedTwoX, maxLongSide);
  }

  const raw30 = rawLegibleLongSide(bitrateBps, aspectWidth, aspectHeight, 30);
  if (raw30 >= boundedTwoX) return boundedTwoX;
  if (raw30 >= boundedOneX) return snapToRungDown(raw30, boundedOneX, boundedTwoX);

  const raw15 = rawLegibleLongSide(bitrateBps, aspectWidth, aspectHeight, 15);
  if (raw15 >= boundedOneX) return boundedOneX;

  const raw10 = rawLegibleLongSide(bitrateBps, aspectWidth, aspectHeight, 10);
  return snapToRungDown(raw10, boundedMin, boundedOneX);
}

export interface MediaLinkEstimatorLimits {
  readonly maximumBitrateBps: number;
  readonly initialBitrateBps: number;
}

export const defaultLinkEstimatorLimits: MediaLinkEstimatorLimits = {
  maximumBitrateBps: MEDIA_MAX_BITRATE_BPS,
  initialBitrateBps: MEDIA_INITIAL_BITRATE_BPS,
};

const QUEUED_MS = 120;
const LAN_INITIAL_BITRATE_BPS = MEDIA_UNPROVEN_CEILING_BPS;
const BANDWIDTH_SAMPLES = 10;
const BASE_RTT_WINDOW_MS = 30_000;
const CEILING_RELAX_MS = 4_000;
/** Minimum bytes delivered during an app-limited interval to treat it as a capacity measurement. */
const MIN_APP_LIMITED_CUT_BYTES = 32 * 1_024;

interface BandwidthSample {
  readonly number: number;
  readonly bytesPerMs: number;
}

function peakBandwidth(samples: readonly BandwidthSample[], after = 0): number | null {
  let peak = 0;
  for (const sample of samples) {
    if (sample.number > after) peak = Math.max(peak, sample.bytesPerMs);
  }
  return peak || null;
}

/**
 * Host-side BBR-style bottleneck estimator shared across all streams carried
 * over one viewer media WebSocket.
 */
export class MediaLinkEstimator {
  capBps: number | null;
  readonly #limits: MediaLinkEstimatorLimits;
  #delivered = 0;
  #deliveredAtMs = 0;
  #firstSentAtMs = 0;
  readonly #sent = new Map<
    string,
    {
      readonly stream: number;
      readonly epoch: number;
      readonly sequence: number;
      readonly delivered: number;
      readonly deliveredAtMs: number;
      readonly firstSentAtMs: number;
      readonly atMs: number;
      readonly bytes: number;
      readonly appLimited: boolean;
    }
  >();
  // App-limited samples may add a higher peak without aging out a saturated measurement.
  readonly #saturated: BandwidthSample[] = [];
  readonly #appLimited: BandwidthSample[] = [];
  #sampleNumber = 0;
  #latest: number | null = null;
  readonly #rtts: Array<{ readonly atMs: number; readonly ms: number }> = [];
  readonly #sends: Array<{ readonly atMs: number; readonly bytes: number }> = [];
  #clearSinceMs: number | null = null;
  #lastAckMs: number | null = null;
  #decidedAtMs = -Infinity;
  #sampleCutAtMs = -Infinity;
  #queue: (QueueObservation & { readonly confirmed: boolean }) | null = null;
  #provenCeiling: {
    readonly bitrateBps: number;
    readonly atMs: number;
    readonly congested: boolean;
    readonly measured: boolean;
  } | null = null;
  #bottleneckBps = 0;
  #overshootCount = 0;
  #lastCutAtMs = -Infinity;
  #probedSinceCut = false;
  #startupExited = false;
  #startupLastBw = 0;
  #lastQueueMs = 0;
  #creditExhaustedAtMs = -Infinity;
  #creditExhaustedCount = 0;

  constructor(limits: MediaLinkEstimatorLimits = defaultLinkEstimatorLimits) {
    this.#limits = limits;
    this.capBps = limits.initialBitrateBps;
  }

  bandwidthBytesPerMs(): number | null {
    return (
      Math.max(
        peakBandwidth(this.#saturated) ?? 0,
        peakBandwidth(this.#appLimited, this.#sampleNumber - BANDWIDTH_SAMPLES) ?? 0,
      ) || null
    );
  }

  baseRttMs(nowMs: number): number {
    while (this.#rtts.length > 1 && nowMs - this.#rtts[0]!.atMs > BASE_RTT_WINDOW_MS) {
      this.#rtts.shift();
    }
    return this.#rtts[0]?.ms ?? 400;
  }

  hasLanRtt(nowMs: number): boolean {
    return this.baseRttMs(nowMs) < 20;
  }

  #recordRtt(ms: number, nowMs: number): void {
    // A newer, lower RTT outlives every higher sample it replaces.
    while (this.#rtts.length && this.#rtts.at(-1)!.ms >= ms) this.#rtts.pop();
    this.#rtts.push({ atMs: nowMs, ms });
  }

  creditBytes(nowMs: number, ceilingBytes: number, bw = this.bandwidthBytesPerMs()): number {
    if (bw === null) return Math.min(ceilingBytes, INITIAL_CREDIT_BYTES);
    const rate = Math.min(bw, 2 * (this.#latest ?? bw));
    return Math.min(ceilingBytes, Math.max(64 * 1_024, rate * (2 * this.baseRttMs(nowMs) + 100)));
  }

  sent(stream: number, sequence: number, bytes: number, nowMs: number, epoch = 0): void {
    if (this.#sent.size === 0) {
      this.#firstSentAtMs = nowMs;
      this.#deliveredAtMs = nowMs;
      if (
        this.#lastAckMs !== null &&
        nowMs - this.#lastAckMs > Math.max(400, 2 * this.baseRttMs(nowMs))
      ) {
        this.#queue = null;
      }
    }
    this.#sends.push({ atMs: nowMs, bytes });
    while (this.#sends[0] && nowMs - this.#sends[0].atMs > 1_000) this.#sends.shift();
    this.#sent.set(`${stream}:${epoch}:${sequence}`, {
      stream,
      epoch,
      sequence,
      delivered: this.#delivered,
      deliveredAtMs: this.#deliveredAtMs,
      firstSentAtMs: this.#firstSentAtMs,
      atMs: nowMs,
      bytes,
      appLimited: this.#sendRateBps(nowMs) < (this.capBps ?? this.#limits.maximumBitrateBps) * 0.6,
    });
  }

  roundTrip(ms: number, nowMs: number): void {
    if (ms >= 0 && Number.isFinite(ms)) {
      this.#recordRtt(ms, nowMs);
      this.#maybePromoteLanInitialCap(nowMs);
    }
  }

  #maybePromoteLanInitialCap(nowMs: number): void {
    if (
      this.#decidedAtMs === -Infinity &&
      this.#limits.initialBitrateBps === MEDIA_INITIAL_BITRATE_BPS &&
      this.capBps === MEDIA_INITIAL_BITRATE_BPS &&
      this.hasLanRtt(nowMs)
    ) {
      this.capBps = Math.min(LAN_INITIAL_BITRATE_BPS, this.#limits.maximumBitrateBps);
    }
  }

  forgetStream(stream: number): void {
    for (const [key, entry] of this.#sent) {
      if (entry.stream === stream) this.#sent.delete(key);
    }
  }

  ack(stream: number, sequence: number, nowMs: number, epoch = 0): void {
    const key = `${stream}:${epoch}:${sequence}`;
    const frame = this.#sent.get(key);
    if (!frame) return;
    for (const [entryKey, entry] of this.#sent) {
      if (entry.stream !== stream) continue;
      if (entry.epoch > epoch || (entry.epoch === epoch && entry.sequence > sequence)) continue;
      this.#delivered += entry.bytes;
      this.#sent.delete(entryKey);
    }
    this.#deliveredAtMs = nowMs;
    this.#firstSentAtMs = Math.max(this.#firstSentAtMs, frame.atMs);
    const deliveredDelta = this.#delivered - frame.delivered;
    const interval = Math.max(frame.atMs - frame.firstSentAtMs, nowMs - frame.deliveredAtMs);
    let sample: number | null = null;
    if (interval > 0 && deliveredDelta > 0) {
      sample = deliveredDelta / interval;
      const samples = frame.appLimited ? this.#appLimited : this.#saturated;
      samples.push({ number: ++this.#sampleNumber, bytesPerMs: sample });
      if (samples.length > BANDWIDTH_SAMPLES) samples.shift();
      this.#latest = sample;
    }
    const hadRtt = this.#rtts.length > 0;
    this.#recordRtt(Math.max(0, nowMs - frame.atMs), nowMs);
    if (!hadRtt) this.#maybePromoteLanInitialCap(nowMs);
    this.#lastAckMs = nowMs;
    const baseRtt = this.baseRttMs(nowMs);
    const queue = nowMs - frame.atMs - baseRtt;
    this.#lastQueueMs = queue;
    if (queue > QUEUED_MS) {
      this.#clearSinceMs = null;
      if (this.#confirmQueue(nowMs, frame.atMs, baseRtt, queue)) {
        // An app-limited small burst delayed by jitter does not measure link capacity; take a
        // gentle proportional cut instead of collapsing the cap to a sparse byte rate.
        const measuredSample =
          !frame.appLimited || deliveredDelta >= MIN_APP_LIMITED_CUT_BYTES ? sample : null;
        this.#cut(nowMs, baseRtt, measuredSample);
      }
    } else {
      this.#queue = null;
      if (queue < CLEAR_MS) {
        if (sample !== null && !frame.appLimited) {
          const bitrateBps = (peakBandwidth(this.#saturated) ?? sample) * 8_000;
          if (!this.#provenCeiling) {
            // Preserve a capacity-dependent ceiling during subsequent app-limited/idle periods
            // while flagging `congested: false` so active startup is not prematurely stalled.
            this.#provenCeiling = { bitrateBps, atMs: nowMs, congested: false, measured: true };
          } else if (this.#provenCeiling.congested) {
            // Only lift a congestion ceiling when delivery clearly exceeds the prior bottleneck,
            // so probing near an unchanged bottleneck cannot bump the ceiling and trigger loops.
            if (this.#bottleneckBps > 0 && bitrateBps > this.#bottleneckBps * 1.15) {
              this.#provenCeiling = { bitrateBps, atMs: nowMs, congested: false, measured: true };
              this.#bottleneckBps = 0;
              this.#overshootCount = 0;
            }
          } else if (bitrateBps > this.#provenCeiling.bitrateBps) {
            // Repeating a cap-limited measurement cannot restart the recovery clock.
            this.#provenCeiling = { bitrateBps, atMs: nowMs, congested: false, measured: true };
          }
        }
        this.#clear(nowMs, baseRtt, frame.appLimited);
      }
      // In the neutral [CLEAR_MS, QUEUED_MS] band, skip probing without wiping out
      // accumulated clear-link progress so mild jitter does not stall ceiling relaxation.
    }
  }

  /** Earliest blind cut for this backlog, including the post-ACK drain and cut holds. */
  nextStallAt(baseRtt: number, oldestSentAtMs: number): number {
    const cap = this.capBps ?? this.#limits.maximumBitrateBps;
    if (cap <= MEDIA_MIN_BITRATE_BPS) return Infinity;
    return Math.max(
      this.#stallConfirmationAt(baseRtt, oldestSentAtMs),
      this.#decidedAtMs +
        (MEDIA_MIN_BITRATE_BPS >= cap * 0.95
          ? Math.max(1_000, 4 * baseRtt)
          : Math.max(500, baseRtt)),
    );
  }

  // A measured cut waits for pre-cut traffic to drain while ACKs still arrive.
  #stallConfirmationAt(baseRtt: number, oldestSentAtMs: number): number {
    return Math.max(
      oldestSentAtMs + baseRtt + Math.max(400, 2 * baseRtt),
      oldestSentAtMs <= this.#sampleCutAtMs
        ? (this.#lastAckMs ?? this.#sampleCutAtMs) + Math.max(2_000, 4 * baseRtt)
        : -Infinity,
    );
  }

  stalled(nowMs: number, oldestSentAtMs: number): void {
    const baseRtt = this.baseRttMs(nowMs);
    const queue = nowMs - oldestSentAtMs - baseRtt;
    if (queue <= QUEUED_MS) return;
    this.#clearSinceMs = null;
    if (nowMs < this.#stallConfirmationAt(baseRtt, oldestSentAtMs)) return;
    if (!this.#queue?.confirmed) {
      this.#queue = { ...observeQueue(this.#queue, nowMs, queue), confirmed: true };
    }
    this.#cut(nowMs, baseRtt, null);
  }

  /**
   * Records that a stream pacer had to drop a frame and skip-to-keyframe due to
   * credit exhaustion or socket congestion. Prevents aggressive WAN startup from
   * overshooting constrained bottlenecks into repeated credit-exhaustion loops.
   */
  noteCreditExhausted(nowMs: number, congested = false): void {
    this.#clearSinceMs = null;
    const baseRtt = this.baseRttMs(nowMs);
    const windowMs = Math.max(1_500, 8 * baseRtt);
    if (nowMs - this.#creditExhaustedAtMs > windowMs) {
      this.#creditExhaustedCount = 0;
    }
    this.#creditExhaustedAtMs = nowMs;
    this.#creditExhaustedCount += 1;
    const queueing = this.#queue !== null || this.#lastQueueMs >= CLEAR_MS;
    if (!congested && !queueing && this.#creditExhaustedCount < 2) {
      return;
    }
    this.#startupExited = true;
    if (nowMs - this.#decidedAtMs < Math.max(250, baseRtt)) return;
    const cap = this.capBps ?? this.#limits.maximumBitrateBps;
    const satBw = peakBandwidth(this.#saturated);
    if (satBw === null) {
      // A constrained startup can exhaust credit before delivering a saturated sample.
      // Back off proportionally without treating sparse delivery as measured capacity.
      const target = Math.max(MEDIA_MIN_BITRATE_BPS, Math.floor(cap * 0.75));
      if (target < cap) this.#recordCongestionCut(nowMs, baseRtt, target, cap, false);
      return;
    }
    const recentSat = this.#saturated.at(-1)?.bytesPerMs ?? satBw;
    const measured = Math.min(satBw, recentSat);
    const measuredBps = measured * 8_000;
    // 0.80 * 1.25 = 1.00: gives clean recovery right to the bottleneck without overshoot
    // and leaves room for large (12x) keyframes inside `bw * creditAgeBudgetMs`.
    let target = Math.max(MEDIA_MIN_BITRATE_BPS, Math.floor(measuredBps * 0.8));
    // If credit keeps exhausting even though cap is already at or below measured delivery
    // (e.g., oversized keyframes exceeding `bw * budgetMs`), step cap down to break any
    // keyframe-only fixed point so deltas can resume flowing.
    if (target >= cap * 0.95) {
      if (this.#creditExhaustedCount < 2 || cap <= MEDIA_MIN_BITRATE_BPS) return;
      target = Math.max(MEDIA_MIN_BITRATE_BPS, Math.floor(cap * 0.75));
    }
    this.#recordCongestionCut(nowMs, baseRtt, target, measuredBps, true);
  }

  #recordCongestionCut(
    nowMs: number,
    baseRtt: number,
    targetBps: number,
    bottleneckBps: number,
    measured: boolean,
  ): void {
    const distinctEpisode = nowMs - this.#lastCutAtMs >= Math.max(1_000, 4 * baseRtt);
    const sameBottleneck =
      this.#bottleneckBps > 0 &&
      nowMs - this.#lastCutAtMs <= 30_000 &&
      bottleneckBps <= this.#bottleneckBps * 1.25 &&
      bottleneckBps >= this.#bottleneckBps * 0.6;
    if (sameBottleneck) {
      if (distinctEpisode && this.#probedSinceCut) {
        this.#overshootCount = Math.min(4, this.#overshootCount + 1);
        this.#bottleneckBps = Math.min(this.#bottleneckBps, bottleneckBps);
      } else {
        // Same congestion episode or non-probe drain cut: never let an RTT-deflated
        // sample lower the recorded bottleneck ceiling or inflate overshoot backoff.
        this.#bottleneckBps = Math.max(this.#bottleneckBps, bottleneckBps);
      }
    } else {
      this.#overshootCount = 1;
      this.#bottleneckBps = bottleneckBps;
    }
    this.#lastCutAtMs = nowMs;
    this.#probedSinceCut = false;
    this.capBps = targetBps;
    this.#provenCeiling = { bitrateBps: targetBps, atMs: nowMs, congested: true, measured };
    this.#startupExited = true;
    this.#creditExhaustedCount = 0;
    this.#decidedAtMs = nowMs;
    if (measured) this.#sampleCutAtMs = nowMs;
  }

  #confirmQueue(nowMs: number, sentAtMs: number, baseRtt: number, excessMs: number): boolean {
    if (this.#queue?.confirmed) return true;
    const observation = observeQueue(this.#queue, nowMs, excessMs);
    // An ACK burst for frames sent before the first observation cannot confirm a queue.
    const confirmed =
      sentAtMs > observation.observedAtMs &&
      nowMs - observation.sinceMs >= Math.max(400, 2 * baseRtt);
    this.#queue = { ...observation, confirmed };
    return confirmed;
  }

  #sendRateBps(nowMs: number): number {
    const span = Math.min(1_000, Math.max(250, 4 * this.baseRttMs(nowMs)));
    let bytes = 0;
    let count = 0;
    for (const s of this.#sends) {
      if (nowMs - s.atMs > span) continue;
      bytes += s.bytes;
      count += 1;
    }
    return count > 1 ? (bytes * 8_000) / span : 0;
  }

  #cut(nowMs: number, baseRtt: number, deliveringBytesPerMs: number | null): void {
    // An ACK can replace a blind stall cut as soon as it measures delivery.
    if (
      deliveringBytesPerMs === null
        ? nowMs - this.#decidedAtMs < Math.max(500, baseRtt)
        : nowMs - this.#sampleCutAtMs < Math.max(200, baseRtt)
    )
      return;
    const cap = this.capBps ?? this.#limits.maximumBitrateBps;
    const target = Math.max(
      MEDIA_MIN_BITRATE_BPS,
      Math.floor(deliveringBytesPerMs === null ? cap * 0.7 : deliveringBytesPerMs * 8_000 * 0.85),
    );
    // Suppress trivial rounding wobbles (e.g. a draining ACK cutting 1 bps below a recent cut).
    if (
      target >= cap ||
      (nowMs - this.#decidedAtMs < Math.max(1_000, 4 * baseRtt) && target >= cap * 0.95)
    ) {
      return;
    }
    const bottleneckBps = deliveringBytesPerMs === null ? cap : deliveringBytesPerMs * 8_000;
    this.#recordCongestionCut(nowMs, baseRtt, target, bottleneckBps, deliveringBytesPerMs !== null);
    this.#saturated.length = 0;
    this.#appLimited.length = 0;
    if (deliveringBytesPerMs !== null) {
      this.#saturated.push({ number: this.#sampleNumber, bytesPerMs: deliveringBytesPerMs });
    }
  }

  #clear(nowMs: number, baseRtt: number, appLimited: boolean): void {
    if (this.capBps === null) return;
    const unprovenLimit =
      !this.#provenCeiling?.measured && appLimited
        ? Math.min(MEDIA_UNPROVEN_CEILING_BPS, this.#limits.maximumBitrateBps)
        : null;
    // Allow clear app-limited delivery to climb out of the conservative WAN start up to
    // MEDIA_UNPROVEN_CEILING_BPS, but require saturated proof above that ceiling.
    if (unprovenLimit !== null && this.capBps >= unprovenLimit) return;
    this.#clearSinceMs ??= nowMs;
    const fast = baseRtt < 20;
    const proven = this.#provenCeiling;
    // Only use aggressive LAN 2x recovery when the link has not hit a measured bottleneck
    // or repeated overshoots (e.g. low-RTT Wi-Fi or nearby tunnel edge with a throughput cap).
    const fastUncongested =
      fast && !(proven?.congested && (proven.measured || this.#overshootCount >= 2));
    const satPeak = peakBandwidth(this.#saturated);
    // Active (non-app-limited) startup before any congestion ceiling uses BBR-style
    // startup gain so fast WAN/4G links reach full smoothness in ~1 s instead of >5 s,
    // exiting once delivery stops growing with the cap or after any congestion/credit event.
    let startup = !proven?.congested && !fast && !appLimited && !this.#startupExited;
    const waitMs = fastUncongested
      ? 250
      : startup
        ? Math.max(350, 3 * baseRtt)
        : Math.max(500, 4 * baseRtt);
    if (nowMs - Math.max(this.#clearSinceMs, this.#decidedAtMs) < waitMs) return;
    if (
      startup &&
      satPeak !== null &&
      this.#startupLastBw > 0 &&
      satPeak < this.#startupLastBw * 1.15 &&
      this.capBps >= satPeak * 8_000 * 1.35
    ) {
      this.#startupExited = true;
      startup = false;
      if (nowMs - Math.max(this.#clearSinceMs, this.#decidedAtMs) < Math.max(500, 4 * baseRtt)) {
        return;
      }
    }
    const gain = fastUncongested ? 2 : startup ? (this.capBps < 8_000_000 ? 1.5 : 1.25) : 1.25;
    let probe = this.capBps * gain;
    if (startup && satPeak !== null) {
      probe = Math.min(probe, Math.max(this.capBps * 1.25, satPeak * 8_000 * 1.9));
    }
    // Sparse ACKs do not erase measured capacity. After CEILING_RELAX_MS of clear delivery,
    // the ceiling grows gradually so a static page can recover from a transient cut.
    // Repeated overshoots at the same bottleneck damp headroom and back off relaxation
    // so steady playback does not cycle through recurring keyframe stalls.
    const clearForMs = proven ? nowMs - Math.max(proven.atMs, this.#clearSinceMs) : 0;
    const overshootBackoff =
      !fastUncongested && proven?.congested && this.#overshootCount >= 2
        ? Math.min(8, 2 ** (this.#overshootCount - 1))
        : 1;
    const relaxMs = (fastUncongested ? CEILING_RELAX_MS / 2 : CEILING_RELAX_MS) * overshootBackoff;
    // On an idle link a few small ACKs give little evidence that a bottleneck cleared.
    const doublingMs = !fastUncongested && appLimited ? 2 * relaxMs : relaxMs;
    const relaxation = 2 ** (Math.max(0, clearForMs - relaxMs) / doublingMs);
    const headroom = fastUncongested
      ? 2
      : proven?.congested && this.#overshootCount >= 2
        ? 1.1
        : 1.25;
    let next = Math.round(
      proven && !startup ? Math.min(probe, proven.bitrateBps * headroom * relaxation) : probe,
    );
    if (unprovenLimit !== null) next = Math.min(next, unprovenLimit);
    if (next <= this.capBps) return;
    if (startup && satPeak !== null) {
      this.#startupLastBw = Math.max(this.#startupLastBw, satPeak);
    }
    this.capBps = next >= this.#limits.maximumBitrateBps ? null : next;
    this.#probedSinceCut = true;
    this.#decidedAtMs = nowMs;
  }
}
