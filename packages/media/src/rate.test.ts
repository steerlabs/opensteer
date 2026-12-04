import { describe, expect, it } from "vitest";
import {
  MEDIA_MIN_BITRATE_BPS,
  MediaLinkEstimator,
  MediaRatePlan,
  legibleLongSide,
} from "./rate.js";

describe("MediaRatePlan & MediaLinkEstimator", () => {
  it("picks cadence keeping >= 0.05 bpp and shrinks on uplink queueing", () => {
    const plan = new MediaRatePlan(60, null);
    const high = plan.plan(1920, 1080);
    expect(high.fps).toBe(60);
    expect(high.bitrateBps).toBeGreaterThanOrEqual(6_000_000);

    // Constrained bitrate drops cadence cleanly rather than starving pixels
    plan.setLimits(60, 1_500_000);
    const low = plan.plan(1920, 1080);
    expect(low.bitrateBps).toBe(1_500_000);
    expect(low.fps).toBe(10);

    // Uplink queueing cuts by 25%, then recovers after 8s healthy
    plan.setLimits(60, null);
    expect(plan.acknowledged(20, 1000, 1920, 1080)).toBe(false);
    expect(plan.acknowledged(300, 2000, 1920, 1080)).toBe(true);
    const cut = plan.uplink.estimate!;
    expect(cut).toBeLessThan(plan.ceilingBps(1920, 1080));
    expect(plan.acknowledged(25, 3000, 1920, 1080)).toBe(false);
    expect(plan.acknowledged(25, 11_000, 1920, 1080)).toBe(true);
    expect(plan.uplink.estimate!).toBeGreaterThan(cut);
  });

  it("computes quantized legible long side for constrained bitrates", () => {
    expect(legibleLongSide(null, 1920, 1080)).toBe(3840);
    expect(legibleLongSide(300_000, 1920, 1080)).toBeLessThan(1200);
    expect(legibleLongSide(100_000, 1920, 1080)).toBe(640);
  });

  it("probes upward on fast clear links and cuts under persistent queueing", () => {
    const link = new MediaLinkEstimator({
      maximumBitrateBps: 20_000_000,
      initialBitrateBps: 2_500_000,
    });
    link.roundTrip(5, 0);

    // Drive sustained fast busy traffic (~3 Mbps) at 5ms RTT -> cap should double quickly
    let now = 10;
    for (let seq = 1; seq <= 25; seq += 1) {
      link.sent(1, seq, 10_000, now);
      link.ack(1, seq, now + 5);
      now += 20;
    }
    expect(link.capBps === null || link.capBps > 2_500_000).toBe(true);

    // Now simulate persistent queueing on a slow handover
    const capBefore = link.capBps ?? 20_000_000;
    let t = now + 50;
    for (let seq = 26; seq <= 40; seq += 1) {
      link.sent(1, seq, 50_000, t);
      link.ack(1, seq, t + 650);
      t += 120;
    }
    expect(link.capBps).not.toBeNull();
    expect(link.capBps!).toBeLessThan(capBefore);
    expect(link.capBps!).toBeGreaterThanOrEqual(MEDIA_MIN_BITRATE_BPS);
  });
});
