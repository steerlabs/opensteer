import { describe, expect, it } from "vitest";
import {
  MEDIA_INITIAL_BITRATE_BPS,
  MEDIA_MAX_BITRATE_BPS,
  MEDIA_UNPROVEN_CEILING_BPS,
  MediaLinkEstimator,
  MediaRatePlan,
  legibleLongSide,
  motionFirstLongSide,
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

    // A single uplink spike leaves the rate alone, then a standing queue cuts by 25%.
    plan.setLimits(60, null);
    const ack = (delayMs: number, nowMs: number) => plan.acknowledged(delayMs, nowMs, 1920, 1080);
    expect(ack(20, 1_000)).toBe(false);
    expect(ack(300, 2_000)).toBe(false);
    expect(ack(500, 2_100)).toBe(false);
    expect(ack(25, 2_200)).toBe(false);
    expect(ack(300, 2_600)).toBe(false);
    expect(ack(300, 2_950)).toBe(true);
    const ceiling = plan.ceilingBps(1920, 1080);
    expect(plan.uplink.estimate).toBe(Math.floor(ceiling * 0.75));
    expect(ack(25, 3_000)).toBe(false);
    expect(ack(90, 4_999)).toBe(false);
    expect(ack(25, 5_000)).toBe(false);
    expect(ack(25, 7_000)).toBe(true);
    expect(plan.uplink.estimate).toBe(Math.floor(Math.floor(ceiling * 0.75) * 1.25));
    expect(ack(25, 9_000)).toBe(true);
    expect(plan.uplink.estimate).toBeNull();
  });

  it("computes quantized legible long side and motion-first rungs for constrained bitrates", () => {
    expect(legibleLongSide(null, 1920, 1080)).toBe(3840);
    expect(legibleLongSide(300_000, 1920, 1080)).toBeLessThan(1200);
    expect(legibleLongSide(100_000, 1920, 1080)).toBe(640);

    // At 2.5 Mbps on 16:10, 30 fps fits at 1600px rather than holding 2560px at 10 fps.
    expect(motionFirstLongSide(2_500_000, 16, 10, 960, 1280, 2560)).toBe(1600);
    // 4:3 has more pixels at the same long side -> steps to 1440 so 30 fps still holds.
    expect(motionFirstLongSide(2_500_000, 4, 3, 960, 1280, 2560)).toBe(1440);
    // Once bitrate covers 2560x1600 @ 30 fps (~6.14 Mbps), full Retina returns.
    expect(motionFirstLongSide(6_500_000, 16, 10, 960, 1280, 2560)).toBe(2560);
    // Below 30 fps at 1x floor, hold 1x floor while 15 fps fits before shrinking further.
    expect(motionFirstLongSide(1_200_000, 16, 10, 960, 1280, 2560)).toBe(1280);
    expect(motionFirstLongSide(500_000, 16, 10, 960, 1280, 2560)).toBe(1120);
    expect(motionFirstLongSide(350_000, 16, 10, 960, 1280, 2560)).toBe(960);
  });

  it("starts at the default WAN rate and promotes only a default, uncut LAN link", () => {
    const link = new MediaLinkEstimator();
    expect(link.capBps).toBe(MEDIA_INITIAL_BITRATE_BPS);
    link.roundTrip(20, 0);
    expect(link.capBps).toBe(MEDIA_INITIAL_BITRATE_BPS);
    link.roundTrip(19, 10);
    expect(link.capBps).toBe(MEDIA_UNPROVEN_CEILING_BPS);
    expect(new MediaRatePlan(60, link.capBps).plan(2560, 1600)).toEqual({
      bitrateBps: 14_000_000,
      fps: 60,
    });

    const limited = new MediaLinkEstimator({
      maximumBitrateBps: 4_000_000,
      initialBitrateBps: MEDIA_INITIAL_BITRATE_BPS,
    });
    limited.roundTrip(5, 0);
    expect(limited.capBps).toBe(4_000_000);
  });

  it("samples sparse frames from their send time and keeps a higher saturated peak through idle", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(5, 0);
    link.sent(1, 1, 1_500, 10);
    link.ack(1, 1, 15);
    expect(link.bandwidthBytesPerMs()).toBe(300);

    for (let sequence = 2; sequence <= 13; sequence += 1) {
      const now = sequence * 20;
      link.sent(1, sequence, 30_000, now);
      link.ack(1, sequence, now + 5);
    }
    expect(link.bandwidthBytesPerMs()).toBe(6_000);
    for (let sequence = 14; sequence <= 27; sequence += 1) {
      const now = sequence * 3_000;
      link.sent(1, sequence, 1_500, now);
      link.ack(1, sequence, now + 5);
    }
    expect(link.bandwidthBytesPerMs()).toBe(6_000);
    expect(link.creditBytes(100_000, 1_048_576)).toBe(66_000);
    expect(link.capBps).toBeNull();
  });

  it("keeps a clean propagation sample through sustained frame ACK delay", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(8, 0);
    for (let now = 16; now < 30_000; now += 16) link.roundTrip(100, now);
    expect(link.baseRttMs(30_000)).toBe(8);
    expect(link.baseRttMs(30_001)).toBe(100);
  });

  it("relaxes a cut even when saturated delivery repeatedly matches the old peak", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(25, 0);
    link.stalled(500, 0);
    expect(link.capBps).toBe(1_750_000);
    // 1.76 Mbps at 40 fps remains saturated at the first probe (2.2 Mbps).
    for (let now = 525; now < 6_500; now += 25) {
      link.sent(1, now, 5_500, now);
      link.ack(1, now, now + 25);
    }
    expect(link.capBps).toBeGreaterThan(2_500_000);
  });

  it("uses the longer send interval when ACKs bunch together", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(5, 0);
    link.sent(1, 1, 100, 80);
    link.sent(2, 1, 100, 90);
    link.ack(1, 1, 110);
    link.sent(2, 2, 119_900, 200);
    link.ack(2, 2, 201);
    expect(link.bandwidthBytesPerMs()).toBe(1_000);
  });

  it("leaves the cap alone through a late ACK burst and cuts a confirmed standing queue", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(5, 0);
    link.sent(1, 1, 1_000, 10);
    link.sent(1, 2, 1_000, 20);
    link.ack(1, 1, 510);
    expect(link.capBps).toBe(MEDIA_UNPROVEN_CEILING_BPS);
    link.ack(1, 2, 511);
    expect(link.capBps).toBe(MEDIA_UNPROVEN_CEILING_BPS);

    link.sent(1, 3, 150_000, 520);
    link.sent(1, 4, 1_000, 521);
    link.ack(1, 4, 1_221);
    expect(link.capBps).toBe(Math.floor((151_000 / 701) * 8_000 * 0.85));
  });

  it("cuts on the oldest overdue frame, rate-limits repeated stalls and recovers on sparse ACKs", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(5, 0);
    link.sent(1, 1, 1_000, 10);
    link.stalled(414, 10);
    expect(link.capBps).toBe(MEDIA_UNPROVEN_CEILING_BPS);
    link.stalled(415, 10);
    expect(link.capBps).toBe(Math.floor(MEDIA_UNPROVEN_CEILING_BPS * 0.7));
    link.stalled(914, 10);
    expect(link.capBps).toBe(Math.floor(MEDIA_UNPROVEN_CEILING_BPS * 0.7));
    link.stalled(915, 10);
    expect(link.capBps).toBe(Math.floor(Math.floor(MEDIA_UNPROVEN_CEILING_BPS * 0.7) * 0.7));
    link.forgetStream(1);

    for (let now = 2_000; now <= 3_000; now += 500) {
      link.sent(1, now, 100, now);
      link.ack(1, now, now + 5);
    }
    expect(link.capBps).toBeGreaterThan(Math.floor(MEDIA_UNPROVEN_CEILING_BPS * 0.7));
    for (let now = 3_500; now <= 6_000; now += 500) {
      link.sent(1, now, 100, now);
      link.ack(1, now, now + 5);
    }
    expect(link.capBps).toBeNull();
  });

  it("retains a 3 Mbps link's ceiling between scrolls during nine seconds of cursor blinks", () => {
    const link = new MediaLinkEstimator({
      initialBitrateBps: 6_000_000,
      maximumBitrateBps: MEDIA_MAX_BITRATE_BPS,
    });
    const rttMs = 50;
    const bottleneckBps = 3_000_000;
    link.roundTrip(rttMs, 0);
    const inFlight: Array<{ sequence: number; ackAt: number }> = [];
    let sequence = 0;
    let deliveredAt = 0;
    const cap = () => link.capBps ?? MEDIA_MAX_BITRATE_BPS;
    const advance = (now: number) => {
      while (inFlight[0] && inFlight[0].ackAt <= now) {
        const ack = inFlight.shift()!;
        link.ack(1, ack.sequence, ack.ackAt);
      }
    };
    const send = (now: number, bytes: number) => {
      deliveredAt = Math.max(now, deliveredAt) + (bytes * 8_000) / bottleneckBps;
      link.sent(1, ++sequence, bytes, now);
      inFlight.push({ sequence, ackAt: deliveredAt + rttMs });
    };
    const scroll = (start: number) => {
      for (let now = start; now < start + 3_000; now += 20) {
        advance(now);
        send(now, Math.round(cap() / 400));
      }
    };

    scroll(0);
    for (let now = 3_000; now < 12_000; now += 500) {
      advance(now);
      send(now, 1_000);
      expect(cap()).toBeLessThanOrEqual(1.5 * bottleneckBps);
    }
    advance(12_000);
    expect(cap()).toBeGreaterThan(2_000_000);
    expect(cap()).toBeLessThanOrEqual(1.5 * bottleneckBps);
    scroll(12_000);
    advance(15_000);
    expect(cap()).toBeLessThanOrEqual(1.25 * bottleneckBps);
  });

  it("climbs out of the WAN start up to the unproven ceiling on clear idle ACKs, then requires saturated proof", () => {
    const link = new MediaLinkEstimator();
    const rttMs = 80;
    link.roundTrip(rttMs, 0);
    for (let now = 500; now <= 15_000; now += 500) {
      link.sent(1, now / 500, 1_000, now);
      link.ack(1, now / 500, now + rttMs);
    }
    expect(link.capBps).toBe(MEDIA_UNPROVEN_CEILING_BPS);
  });

  it("does not undershoot with blind stall cuts on pre-cut backlog after a measured cut", () => {
    const link = new MediaLinkEstimator({
      initialBitrateBps: MEDIA_MAX_BITRATE_BPS,
      maximumBitrateBps: MEDIA_MAX_BITRATE_BPS,
    });
    const rttMs = 80;
    link.roundTrip(rttMs, 0);
    // Queue frames before the link drops from 20 Mbps to 1.5 Mbps.
    for (let seq = 1; seq <= 10; seq += 1) {
      link.sent(1, seq, 30_000, seq * 20);
    }
    // Blind stall cut at 500 ms before the first slow ACK arrives.
    link.stalled(500, 20);
    expect(link.capBps).toBe(14_000_000);
    // Measured cut at 1000 ms (~1.5 Mbps delivery -> ~1.275 Mbps).
    link.ack(1, 5, 1_000);
    const measuredCap = link.capBps!;
    expect(measuredCap).toBeLessThan(2_000_000);
    expect(measuredCap).toBeGreaterThan(800_000);
    // Draining pre-cut backlog while ACKs continue at ~1.5 Mbps must not trigger extra blind stall cuts.
    link.sent(1, 11, 30_000, 1_100);
    link.ack(1, 6, 1_160);
    link.stalled(1_500, 140);
    expect(link.capBps).toBe(measuredCap);
    link.ack(1, 8, 1_520);
    link.stalled(2_000, 180);
    expect(link.capBps).toBe(measuredCap);
    // A frame sent AFTER the measured cut stalling still cuts cleanly.
    link.stalled(2_200, 1_100);
    expect(link.capBps).toBeLessThan(measuredCap);
  });
});
