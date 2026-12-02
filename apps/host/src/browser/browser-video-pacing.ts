import type { BrowserRasterDensity } from "@opensteer/protocol/browser";
import { DisplayLinkRate } from "../computer-use/display-link-rate.js";
import { DisplayViewerBitrate } from "../computer-use/display-viewer-bitrate.js";

const minBrowserVideoBitrateBps = 400_000;
const initialBrowserVideoBitrateBps = 4_000_000;
const maxBrowserVideoBitrateBps = 12_000_000;
const maxVideoCreditBytes = 4 * 1_024 * 1_024;
const minVideoCreditBytes = 512 * 1_024;
const overflowBackoffInitialMs = 500;
const overflowBackoffMaxMs = 8_000;
const healthyFramesBeforeBackoffReset = 5;

export interface BrowserVideoBudget {
  readonly maxBitrateBps: number;
  readonly maxFps: number;
  readonly densityCap: BrowserRasterDensity;
}

/**
 * Per-viewer video congestion and bitrate estimator for H.264 browser streams.
 *
 * Reuses `DisplayLinkRate` (BBR-style bandwidth + base RTT tracking) and
 * `DisplayViewerBitrate` (long-window stall detector) tuned for Retina browser
 * tabs (400 kbps – 12 Mbps). Reduces bitrate and frame rate first (IDR-free!)
 * before capping capture density, and applies per-viewer exponential backoff on
 * overflow-driven keyframe requests so one congested viewer cannot cause IDR
 * storms for other viewers on the same tab.
 */
export class BrowserVideoPacing {
  readonly #link = new DisplayLinkRate({
    initialBitrate: initialBrowserVideoBitrateBps,
    maximumBitrate: maxBrowserVideoBitrateBps,
  });
  #viewer = new DisplayViewerBitrate();
  #nextSeq = 0;
  #minDelayMs = Infinity;
  #overflowBackoffMs = overflowBackoffInitialMs;
  #lastOverflowKeyframeAt = -Infinity;
  #healthyFramesSinceOverflow = 0;
  #lastBudget: BrowserVideoBudget = {
    maxBitrateBps: initialBrowserVideoBitrateBps,
    maxFps: 30,
    densityCap: 2,
  };

  get budget(): BrowserVideoBudget {
    return this.#lastBudget;
  }

  /** Records an outbound H.264 frame and returns its pacing sequence handle. */
  sent(bytes: number, now: number): number {
    const seq = ++this.#nextSeq;
    this.#link.sent(seq, bytes, now);
    return seq;
  }

  /**
   * Records a viewer `stream.ack` for an H.264 frame.
   * Returns true if the quantized bitrate/fps/density budget changed.
   */
  ack(seq: number, bytes: number, delayMs: number, now: number): boolean {
    this.#link.ack(seq, now);
    if (delayMs < this.#minDelayMs) this.#minDelayMs = delayMs;
    this.#viewer.ack(now, bytes, delayMs, Number.isFinite(this.#minDelayMs) ? this.#minDelayMs : 0);
    this.#healthyFramesSinceOverflow += 1;
    if (this.#healthyFramesSinceOverflow >= healthyFramesBeforeBackoffReset) {
      this.#overflowBackoffMs = overflowBackoffInitialMs;
    }
    return this.#recomputeBudget();
  }

  /** Records a stall when the oldest outstanding H.264 frame is waiting. */
  stalled(oldestSentAt: number, now: number): boolean {
    this.#link.stalled(now, oldestSentAt);
    const base = Number.isFinite(this.#minDelayMs) ? this.#minDelayMs : 0;
    this.#viewer.stall(now, Math.max(0, now - oldestSentAt - base), oldestSentAt);
    return this.#recomputeBudget();
  }

  /** Outstanding byte credit allowed for this viewer's H.264 FIFO (512 KiB – 4 MiB). */
  creditBytes(now: number): number {
    const estimated = this.#link.creditBytes(now, maxVideoCreditBytes);
    return Math.min(maxVideoCreditBytes, Math.max(minVideoCreditBytes, Math.round(estimated)));
  }

  /**
   * Returns true when this viewer is allowed to trigger an overflow-driven IDR
   * keyframe request, enforcing per-viewer exponential backoff (500 ms -> 8 s).
   */
  allowOverflowKeyframe(now: number): boolean {
    this.#healthyFramesSinceOverflow = 0;
    if (now - this.#lastOverflowKeyframeAt < this.#overflowBackoffMs) {
      return false;
    }
    this.#lastOverflowKeyframeAt = now;
    this.#overflowBackoffMs = Math.min(overflowBackoffMaxMs, this.#overflowBackoffMs * 2);
    return true;
  }

  /** Milliseconds until the next overflow-driven keyframe request is permitted (0 if allowed now). */
  overflowRetryDelayMs(now: number): number {
    const remaining = this.#overflowBackoffMs - (now - this.#lastOverflowKeyframeAt);
    return remaining > 0 ? Math.ceil(remaining) : 0;
  }

  reset(): void {
    this.#link.forget();
    this.#viewer = new DisplayViewerBitrate();
    this.#minDelayMs = Infinity;
    this.#overflowBackoffMs = overflowBackoffInitialMs;
    this.#lastOverflowKeyframeAt = -Infinity;
    this.#healthyFramesSinceOverflow = 0;
    this.#lastBudget = {
      maxBitrateBps: initialBrowserVideoBitrateBps,
      maxFps: 30,
      densityCap: 2,
    };
  }

  #recomputeBudget(): boolean {
    const linkCap = this.#link.cap ?? maxBrowserVideoBitrateBps;
    // Scale DisplayViewerBitrate's 4 Mbps cap only when it actively capped below max.
    const viewerCap = this.#viewer.cap ?? maxBrowserVideoBitrateBps;
    const rawBitrate = Math.max(
      minBrowserVideoBitrateBps,
      Math.min(maxBrowserVideoBitrateBps, Math.min(linkCap, viewerCap)),
    );
    // Quantize bitrate to clean 200 kbps steps to avoid chattering encoder reconfigures.
    const quantizedBitrate = Math.max(
      minBrowserVideoBitrateBps,
      Math.min(maxBrowserVideoBitrateBps, Math.round(rawBitrate / 200_000) * 200_000),
    );
    const maxFps = quantizedBitrate >= 2_000_000 ? 30 : quantizedBitrate >= 1_000_000 ? 24 : 15;
    // Lower bitrate and fps first (IDR-free) before capping capture density.
    const densityCap: BrowserRasterDensity =
      quantizedBitrate >= 1_200_000 ? 2 : quantizedBitrate >= 700_000 ? 1.5 : 1;

    const prev = this.#lastBudget;
    const bitrateDelta = Math.abs(quantizedBitrate - prev.maxBitrateBps) / prev.maxBitrateBps;
    if (bitrateDelta < 0.15 && maxFps === prev.maxFps && densityCap === prev.densityCap) {
      return false;
    }
    this.#lastBudget = { maxBitrateBps: quantizedBitrate, maxFps, densityCap };
    return true;
  }
}
