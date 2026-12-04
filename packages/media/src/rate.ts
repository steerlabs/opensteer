/**
 * Producer rate ladder (`MediaRatePlan` + `MediaUplinkRate`) and Host-side
 * BBR-style viewer link estimator (`MediaLinkEstimator`).
 *
 * Adapted directly from Opensteer's production Mac display rate control
 * (`MacVideoRate.swift` & `display-link-rate.ts`) so browser and display
 * streams share one proven congestion & sharpness policy.
 */

export const MEDIA_MIN_BITRATE_BPS = 150_000;
export const MEDIA_MAX_BITRATE_BPS = 20_000_000;
export const MEDIA_INITIAL_BITRATE_BPS = 2_500_000;
export const MEDIA_CEILING_BPP = 0.15;
export const MEDIA_CADENCE_BPP = 0.05;
export const MEDIA_CADENCES_FPS = [60, 30, 20, 15, 10] as const;

export interface RatePlan {
  readonly bitrateBps: number;
  readonly fps: number;
}

/**
 * Producer-side uplink estimator: reacts only to queueing delay beyond the
 * path's baseline RTT (so a fast distant Host keeps full quality).
 */
export class MediaUplinkRate {
  static readonly queueingThresholdMs = 250;
  static readonly reduceIntervalMs = 1_000;
  static readonly recoverAfterMs = 8_000;
  static readonly baselineWindowMs = 10_000;

  #estimate: number | null = null;
  #reducedAtMs = -Infinity;
  #healthySinceMs: number | null = null;
  readonly #delays: Array<{ readonly atMs: number; readonly delayMs: number }> = [];

  get estimate(): number | null {
    return this.#estimate;
  }

  acknowledged(delayMs: number, nowMs: number, ceilingBps: number): boolean {
    while (this.#delays[0] && nowMs - this.#delays[0].atMs > MediaUplinkRate.baselineWindowMs) {
      this.#delays.shift();
    }
    this.#delays.push({ atMs: nowMs, delayMs });
    let baseline = delayMs;
    for (const sample of this.#delays) {
      if (sample.delayMs < baseline) baseline = sample.delayMs;
    }

    if (delayMs - baseline >= MediaUplinkRate.queueingThresholdMs) {
      this.#healthySinceMs = null;
      if (nowMs - this.#reducedAtMs < MediaUplinkRate.reduceIntervalMs) return false;
      this.#reducedAtMs = nowMs;
      const base = Math.min(ceilingBps, this.#estimate ?? Number.MAX_SAFE_INTEGER);
      const next = Math.max(MEDIA_MIN_BITRATE_BPS, Math.floor(base * 0.75));
      if (next === this.#estimate) return false;
      this.#estimate = next;
      return true;
    }

    if (this.#estimate === null) return false;
    if (this.#healthySinceMs === null) {
      this.#healthySinceMs = nowMs;
      return false;
    }
    if (nowMs - this.#healthySinceMs < MediaUplinkRate.recoverAfterMs) return false;
    this.#healthySinceMs = nowMs;
    const next = Math.floor(this.#estimate * 1.1);
    this.#estimate = next >= ceilingBps ? null : next;
    return true;
  }

  reset(): void {
    this.#estimate = null;
    this.#reducedAtMs = -Infinity;
    this.#healthySinceMs = null;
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

/**
 * Computes the largest legible long-side resolution that keeps at least
 * `MEDIA_CADENCE_BPP` at the slowest cadence (`10 fps`) for a given bitrate.
 */
export function legibleLongSide(
  bitrateBps: number | null,
  aspectWidth: number,
  aspectHeight: number,
  minLongSide = 640,
  maxLongSide = 3840,
): number {
  if (bitrateBps === null || aspectWidth <= 0 || aspectHeight <= 0) return maxLongSide;
  const ratio = Math.min(aspectWidth, aspectHeight) / Math.max(aspectWidth, aspectHeight);
  const maxPixels = bitrateBps / (MEDIA_CADENCE_BPP * 10);
  const rawLongSide = Math.sqrt(maxPixels / Math.max(0.1, ratio));
  // Quantize to multiples of 64 to avoid tiny jitter reconfigures.
  const quantized = Math.floor(rawLongSide / 64) * 64;
  return Math.max(minLongSide, Math.min(maxLongSide, quantized));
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
const CLEAR_MS = 40;
const DRAIN_GAIN = 0.85;
const BANDWIDTH_WINDOW_MS = 2_000;
const BASE_RTT_WINDOW_MS = 10_000;

/**
 * Host-side BBR-style bottleneck estimator shared across all streams carried
 * over one viewer media WebSocket.
 */
export class MediaLinkEstimator {
  capBps: number | null;
  readonly #limits: MediaLinkEstimatorLimits;
  #delivered = 0;
  #deliveredAtMs: number | null = null;
  readonly #sent = new Map<
    string,
    {
      readonly stream: number;
      readonly epoch: number;
      readonly sequence: number;
      readonly delivered: number;
      readonly deliveredAtMs: number | null;
      readonly atMs: number;
      readonly bytes: number;
      readonly sendingBytesPerMs: number;
    }
  >();
  readonly #samples: Array<{ readonly atMs: number; readonly bytesPerMs: number }> = [];
  #latest: number | null = null;
  readonly #rtts: Array<{ readonly atMs: number; readonly ms: number }> = [];
  readonly #sends: Array<{ readonly atMs: number; readonly bytes: number }> = [];
  #clearMs = 0;
  #lastAckMs: number | null = null;
  #lastAckedSentAtMs: number | null = null;
  #decidedAtMs = -Infinity;
  #beforeCut: number | null | undefined;
  #backlogBeforeMs = -Infinity;
  #queuedSinceMs: number | null = null;

  constructor(limits: MediaLinkEstimatorLimits = defaultLinkEstimatorLimits) {
    this.#limits = limits;
    this.capBps = limits.initialBitrateBps;
  }

  bandwidthBytesPerMs(nowMs: number): number | null {
    while (this.#samples[0] && nowMs - this.#samples[0].atMs > BANDWIDTH_WINDOW_MS) {
      this.#samples.shift();
    }
    if (this.#samples.length === 0) return null;
    let max = 0;
    for (const s of this.#samples) if (s.bytesPerMs > max) max = s.bytesPerMs;
    return max;
  }

  baseRttMs(nowMs: number): number {
    while (this.#rtts.length > 1 && nowMs - this.#rtts[0]!.atMs > BASE_RTT_WINDOW_MS) {
      this.#rtts.shift();
    }
    if (this.#rtts.length === 0) return 400;
    let min = this.#rtts[0]!.ms;
    for (const r of this.#rtts) if (r.ms < min) min = r.ms;
    return min;
  }

  creditBytes(nowMs: number, ceilingBytes: number): number {
    const bw = this.bandwidthBytesPerMs(nowMs);
    if (bw === null) return Math.min(ceilingBytes, 128 * 1_024);
    const rate = Math.min(bw, 2 * (this.#latest ?? bw));
    return Math.min(ceilingBytes, Math.max(64 * 1_024, rate * (2 * this.baseRttMs(nowMs) + 100)));
  }

  sent(stream: number, sequence: number, bytes: number, nowMs: number, epoch = 0): void {
    this.#sends.push({ atMs: nowMs, bytes });
    while (this.#sends[0] && nowMs - this.#sends[0].atMs > 1_000) this.#sends.shift();
    this.#sent.set(`${stream}:${epoch}:${sequence}`, {
      stream,
      epoch,
      sequence,
      delivered: this.#delivered,
      deliveredAtMs: this.#deliveredAtMs,
      atMs: nowMs,
      bytes,
      sendingBytesPerMs: this.#sendRateBps(nowMs) / 8_000,
    });
  }

  roundTrip(ms: number, nowMs: number): void {
    if (ms >= 0 && Number.isFinite(ms)) {
      this.#rtts.push({ atMs: nowMs, ms });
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
    const delivered = this.#delivered;
    for (const [entryKey, entry] of this.#sent) {
      if (entry.stream !== stream) continue;
      if (entry.epoch > epoch || (entry.epoch === epoch && entry.sequence > sequence)) continue;
      this.#delivered += entry.bytes;
      this.#sent.delete(entryKey);
    }
    const previous = this.#deliveredAtMs;
    this.#deliveredAtMs = nowMs;
    const since = frame.deliveredAtMs ?? previous;
    const base = frame.deliveredAtMs === null ? delivered : frame.delivered;
    let sample: number | null = null;
    if (since !== null && nowMs > since) {
      sample = (this.#delivered - base) / (nowMs - since);
      this.#samples.push({ atMs: nowMs, bytesPerMs: sample });
      this.#latest = sample;
    }
    this.#rtts.push({ atMs: nowMs, ms: Math.max(0, nowMs - frame.atMs) });
    const gap = this.#lastAckMs === null ? 0 : nowMs - this.#lastAckMs;
    const sentGap = this.#lastAckedSentAtMs === null ? 0 : frame.atMs - this.#lastAckedSentAtMs;
    this.#lastAckMs = nowMs;
    this.#lastAckedSentAtMs = frame.atMs;

    if (this.#beforeCut !== undefined && gap < Math.min(5, sentGap / 4)) {
      this.capBps = this.#beforeCut;
      this.#beforeCut = undefined;
      this.#backlogBeforeMs = nowMs;
      return;
    }
    const baseRtt = this.baseRttMs(nowMs);
    const queue = nowMs - frame.atMs - baseRtt;
    if (queue > QUEUED_MS && frame.atMs >= this.#backlogBeforeMs) {
      this.#clearMs = 0;
      this.#queuedSinceMs ??= nowMs;
      const persistent = nowMs - this.#queuedSinceMs >= Math.max(500, 3 * baseRtt);
      if (sample !== null && persistent) this.#cut(nowMs, sample);
      else if (sample !== null && sample < frame.sendingBytesPerMs * 0.9) {
        this.#cut(nowMs, Math.max(sample, this.bandwidthBytesPerMs(nowMs) ?? sample));
      }
    } else if (queue < CLEAR_MS) {
      this.#queuedSinceMs = null;
      this.#beforeCut = undefined;
      this.#clear(nowMs, gap);
    }
  }

  stalled(nowMs: number, oldestSentAtMs: number): void {
    if (nowMs - oldestSentAtMs - this.baseRttMs(nowMs) <= QUEUED_MS) return;
    this.#clearMs = 0;
    this.#cut(nowMs, null);
  }

  #sendRateBps(nowMs: number): number {
    const span = Math.min(1_000, Math.max(250, 4 * this.baseRttMs(nowMs)));
    let bytes = 0;
    for (const s of this.#sends) if (nowMs - s.atMs <= span) bytes += s.bytes;
    return (bytes * 8_000) / span;
  }

  #cut(nowMs: number, deliveringBytesPerMs: number | null): void {
    if (nowMs - this.#decidedAtMs < Math.max(200, this.baseRttMs(nowMs))) return;
    const rate = deliveringBytesPerMs ?? this.bandwidthBytesPerMs(nowMs);
    if (rate === null) return;
    const target = Math.max(MEDIA_MIN_BITRATE_BPS, Math.floor(rate * 8_000 * DRAIN_GAIN));
    if (target >= (this.capBps ?? this.#limits.maximumBitrateBps)) return;
    this.#beforeCut ??= this.capBps;
    this.capBps = target;
    this.#decidedAtMs = nowMs;
  }

  #clear(nowMs: number, gapMs: number): void {
    if (this.capBps === null) return;
    if (gapMs > 500 || this.#sendRateBps(nowMs) < this.capBps * 0.75) return;
    this.#clearMs += gapMs;
    const baseRtt = this.baseRttMs(nowMs);
    const fast = baseRtt < 20;
    if (this.#clearMs < (fast ? 250 : Math.max(500, 4 * baseRtt))) return;
    const next = this.capBps * (fast ? 2 : 1.25);
    this.capBps = next >= this.#limits.maximumBitrateBps ? null : Math.round(next);
    this.#clearMs = 0;
    this.#decidedAtMs = nowMs;
    this.#beforeCut = undefined;
  }
}
