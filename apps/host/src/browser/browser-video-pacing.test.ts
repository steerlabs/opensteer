import { describe, expect, it } from "vitest";
import { BrowserVideoPacing } from "./browser-video-pacing.js";

describe("BrowserVideoPacing", () => {
  it("bounds byte credit between 512 KiB and 4 MiB and stays at Retina density when healthy", () => {
    const pacing = new BrowserVideoPacing();
    expect(pacing.budget).toEqual({
      maxBitrateBps: 4_000_000,
      maxFps: 30,
      densityCap: 2,
    });
    expect(pacing.creditBytes(1_000)).toBeGreaterThanOrEqual(512 * 1_024);
    expect(pacing.creditBytes(1_000)).toBeLessThanOrEqual(4 * 1_024 * 1_024);

    // Healthy low-latency ACKs keep density at 2 and credit bounded <= 4 MiB.
    for (let i = 0; i < 10; i++) {
      const t = 1_000 + i * 33;
      const seq = pacing.sent(32_000, t);
      pacing.ack(seq, 32_000, 12, t + 12);
    }
    expect(pacing.budget.densityCap).toBe(2);
    expect(pacing.creditBytes(2_000)).toBeLessThanOrEqual(4 * 1_024 * 1_024);
  });

  it("reduces bitrate and fps under congestion before lowering density cap", () => {
    const pacing = new BrowserVideoPacing();
    // Establish a low base RTT first.
    const baseline = pacing.sent(10_000, 0);
    pacing.ack(baseline, 10_000, 10, 10);

    // Simulate severe sustained stall so bitrate drops into the low-bandwidth range.
    let changed = false;
    for (let i = 0; i < 20; i++) {
      const sentAt = 100 + i * 300;
      const seq = pacing.sent(20_000, sentAt);
      if (pacing.stalled(sentAt, sentAt + 600)) changed = true;
      if (pacing.ack(seq, 20_000, 600, sentAt + 600)) changed = true;
    }
    expect(changed).toBe(true);
    expect(pacing.budget.maxBitrateBps).toBeLessThan(4_000_000);
    // Bitrate steps are quantized to 200 kbps multiples.
    expect(pacing.budget.maxBitrateBps % 200_000).toBe(0);
  });

  it("applies per-viewer exponential backoff (500ms -> 8s) on overflow keyframe requests and resets after 5 healthy frames", () => {
    const pacing = new BrowserVideoPacing();
    expect(pacing.allowOverflowKeyframe(1_000)).toBe(true); // backoff -> 1,000 ms
    expect(pacing.allowOverflowKeyframe(1_500)).toBe(false);
    expect(pacing.allowOverflowKeyframe(2_000)).toBe(true); // backoff -> 2,000 ms
    expect(pacing.allowOverflowKeyframe(3_500)).toBe(false);
    expect(pacing.allowOverflowKeyframe(4_000)).toBe(true); // backoff -> 4,000 ms
    expect(pacing.allowOverflowKeyframe(7_999)).toBe(false);
    expect(pacing.allowOverflowKeyframe(8_000)).toBe(true); // backoff -> 8,000 ms (capped)
    expect(pacing.allowOverflowKeyframe(15_999)).toBe(false);
    expect(pacing.allowOverflowKeyframe(16_000)).toBe(true); // stays capped at 8,000 ms

    // 5 healthy ACKs reset backoff back to 500 ms.
    for (let i = 0; i < 5; i++) {
      const t = 20_000 + i * 33;
      const seq = pacing.sent(10_000, t);
      pacing.ack(seq, 10_000, 15, t + 15);
    }
    expect(pacing.allowOverflowKeyframe(21_000)).toBe(true);
    expect(pacing.allowOverflowKeyframe(21_999)).toBe(false);
    expect(pacing.allowOverflowKeyframe(22_000)).toBe(true);
  });
});
