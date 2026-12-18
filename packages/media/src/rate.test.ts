import { describe, expect, it } from "vitest";
import { ViewerStreamPacer } from "./pacing.js";
import {
  MEDIA_INITIAL_BITRATE_BPS,
  MEDIA_MAX_BITRATE_BPS,
  MEDIA_MIN_BITRATE_BPS,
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
      bitrateBps: MEDIA_UNPROVEN_CEILING_BPS,
      fps: 60,
    });
    // 3024x1964 MacBook Pro 14" Retina also gets full 60 fps on LAN without waiting for saturation.
    expect(new MediaRatePlan(60, link.capBps).plan(3024, 1964)).toEqual({
      bitrateBps: MEDIA_UNPROVEN_CEILING_BPS,
      fps: 60,
    });

    const limited = new MediaLinkEstimator({
      maximumBitrateBps: 4_000_000,
      initialBitrateBps: MEDIA_INITIAL_BITRATE_BPS,
    });
    limited.roundTrip(5, 0);
    expect(limited.capBps).toBe(4_000_000);
  });

  it("backs off repeated startup exhaustion before the first delivery sample", () => {
    const link = new MediaLinkEstimator();
    link.noteCreditExhausted(0);
    link.noteCreditExhausted(3_201); // outside the initial 8 RTT window
    expect(link.capBps).toBe(MEDIA_INITIAL_BITRATE_BPS);
    link.noteCreditExhausted(3_210);
    expect(link.capBps).toBe(1_875_000);
    expect(link.bandwidthBytesPerMs()).toBeNull();
    link.noteCreditExhausted(3_609, true);
    expect(link.capBps).toBe(1_875_000);
    link.noteCreditExhausted(3_610, true);
    expect(link.capBps).toBe(1_406_250);
    for (let now = 4_010; now <= 10_000; now += 400) link.noteCreditExhausted(now, true);
    expect(link.capBps).toBe(MEDIA_MIN_BITRATE_BPS);
  });

  it("cuts on socket congestion or queueing with only app-limited samples", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(50, 0);
    link.sent(1, 1, 100, 0);
    link.ack(1, 1, 100);
    link.noteCreditExhausted(100);
    expect(link.capBps).toBe(1_875_000);
    link.noteCreditExhausted(349, true);
    expect(link.capBps).toBe(1_875_000);
    link.noteCreditExhausted(350, true);
    expect(link.capBps).toBe(1_406_250);

    const congested = new MediaLinkEstimator();
    congested.noteCreditExhausted(0, true);
    congested.roundTrip(5, 10);
    expect(congested.capBps).toBe(1_875_000);
  });

  it("keeps fast LAN promotion and probing after an isolated startup miss", () => {
    const link = new MediaLinkEstimator();
    link.noteCreditExhausted(0);
    link.roundTrip(5, 5);
    expect(link.capBps).toBe(MEDIA_UNPROVEN_CEILING_BPS);
    for (let i = 1; i <= 60; i++) {
      link.sent(1, i, 50_000, i * 10);
      link.ack(1, i, i * 10 + 5);
    }
    expect(link.capBps).toBeNull();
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
    // Sparse app-limited ACKs recover up to the unproven ceiling without unlocking the full 20 Mbps max.
    expect(link.capBps).toBe(MEDIA_UNPROVEN_CEILING_BPS);

    // Saturated high-rate delivery proves capacity and unlocks the full ceiling.
    for (let i = 1; i <= 12; i += 1) {
      const sentAt = 6_500 + i * 20;
      link.sent(1, 10_000 + i, 50_000, sentAt);
      link.ack(1, 10_000 + i, sentAt + 5);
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

  it("promotes an initial LAN link on the first fast frame ACK when no pong has arrived yet", () => {
    const link = new MediaLinkEstimator();
    expect(link.capBps).toBe(MEDIA_INITIAL_BITRATE_BPS);
    link.sent(1, 1, 20_000, 100);
    link.ack(1, 1, 104);
    expect(link.capBps).toBe(MEDIA_UNPROVEN_CEILING_BPS);
  });

  it("ramps fast on clear WAN links and stays smooth without keyframe loops on constrained bottlenecks", () => {
    function simulate(bottleneckBps: number, durationMs = 5_000, rttMs = 80) {
      const link = new MediaLinkEstimator();
      const pacer = new ViewerStreamPacer(1, link);
      link.roundTrip(rttMs, 0);
      const inFlight: Array<{ sequence: number; ackAt: number; wireDelayMs: number }> = [];
      let sequence = 0;
      let wireFreeAt = 0;
      let ackedFrames = 0;
      let keyframes = 0;
      let maxWireDelayMs = 0;
      let capAt1500Ms = 0;
      let needKey = true;

      const drainAcks = (now: number) => {
        while (inFlight[0] && inFlight[0].ackAt <= now) {
          const ack = inFlight.shift()!;
          pacer.onAck(1, ack.sequence, ack.ackAt);
          ackedFrames += 1;
          maxWireDelayMs = Math.max(maxWireDelayMs, ack.wireDelayMs);
        }
      };

      for (let now = 20; now <= durationMs; now += 20) {
        drainAcks(now);
        pacer.sweep(now, false);
        const cap = link.capBps ?? MEDIA_MAX_BITRATE_BPS;
        if (now === 1_500) capAt1500Ms = cap;
        const key = needKey || pacer.readyForKey;
        const deltaBytes = Math.round((cap * 0.8) / 400);
        const bytes = key ? deltaBytes * 4 : deltaBytes;
        const seq = ++sequence;
        if (pacer.admit({ epoch: 1, sequence: seq, key, bytes }, now, false)) {
          if (key) keyframes += 1;
          needKey = false;
          wireFreeAt = Math.max(now, wireFreeAt) + (bytes * 8_000) / bottleneckBps;
          const ackAt = wireFreeAt + rttMs;
          inFlight.push({ sequence: seq, ackAt, wireDelayMs: ackAt - now });
        }
      }
      drainAcks(durationMs + 2_000);
      return {
        ackedFrames,
        keyframes,
        maxWireDelayMs,
        capAt1500Ms,
        finalCapBps: link.capBps ?? MEDIA_MAX_BITRATE_BPS,
      };
    }

    const fast = simulate(1_000_000_000);
    expect(fast.capAt1500Ms).toBeGreaterThanOrEqual(8_400_000);
    expect(fast.finalCapBps).toBe(MEDIA_MAX_BITRATE_BPS);
    expect(fast.keyframes).toBe(1);
    expect(fast.ackedFrames).toBeGreaterThanOrEqual(245);

    const fourG = simulate(9_000_000);
    expect(fourG.keyframes).toBeLessThanOrEqual(2);
    expect(fourG.ackedFrames).toBeGreaterThanOrEqual(235);

    const constrained = simulate(3_000_000);
    expect(constrained.keyframes).toBeLessThanOrEqual(2);
    expect(constrained.ackedFrames).toBeGreaterThanOrEqual(235);
    expect(constrained.finalCapBps).toBeLessThanOrEqual(3_800_000);

    const slow = simulate(1_500_000);
    expect(slow.keyframes).toBeLessThanOrEqual(2);
    expect(slow.ackedFrames).toBeGreaterThanOrEqual(230);
    expect(slow.finalCapBps).toBeLessThanOrEqual(2_000_000);
  });

  it("avoids recurring recovery keyframe stalls over 30 s across utilization ratios and frame rates", () => {
    function simulateSteady(bottleneckBps: number, fps: number, util: number, durationMs = 30_000) {
      const rttMs = 80;
      const stepMs = 1_000 / fps;
      const link = new MediaLinkEstimator();
      const pacer = new ViewerStreamPacer(1, link);
      link.roundTrip(rttMs, 0);
      const inFlight: Array<{ sequence: number; ackAt: number }> = [];
      let seq = 0;
      let wireFreeAt = 0;
      let acked = 0;
      let total = 0;
      let keyframes = 0;
      let needKey = true;

      const drain = (now: number) => {
        while (inFlight[0] && inFlight[0].ackAt <= now) {
          const ack = inFlight.shift()!;
          pacer.onAck(1, ack.sequence, ack.ackAt);
          acked += 1;
        }
      };

      for (let now = stepMs; now <= durationMs; now += stepMs) {
        total += 1;
        drain(now);
        pacer.sweep(now, false);
        const cap = link.capBps ?? MEDIA_MAX_BITRATE_BPS;
        const key = needKey || pacer.readyForKey;
        const deltaBytes = Math.round((cap * util) / (8 * fps));
        const bytes = key ? deltaBytes * 4 : deltaBytes;
        const s = ++seq;
        if (pacer.admit({ epoch: 1, sequence: s, key, bytes }, now, false)) {
          if (key) keyframes += 1;
          needKey = false;
          wireFreeAt = Math.max(now, wireFreeAt) + (bytes * 8_000) / bottleneckBps;
          inFlight.push({ sequence: s, ackAt: wireFreeAt + rttMs });
        }
      }
      drain(durationMs + 2_000);
      return { acked, total, keyframes };
    }

    for (const [fps, util] of [
      [50, 0.8],
      [50, 0.9],
      [50, 1.0],
      [30, 0.9],
      [60, 0.9],
    ] as const) {
      const result = simulateSteady(3_000_000, fps, util);
      expect(result.keyframes, `3Mbps ${fps}fps ${util * 100}%`).toBeLessThanOrEqual(4);
      expect(result.acked / result.total, `3Mbps ${fps}fps ${util * 100}%`).toBeGreaterThanOrEqual(
        0.97,
      );
    }
  });

  it("keeps a capacity-dependent ceiling when brief saturated traffic is followed by 10 s of idle ACKs", () => {
    for (const bottleneckBps of [3_000_000, 4_000_000, 5_000_000]) {
      const rttMs = 80;
      const link = new MediaLinkEstimator();
      const pacer = new ViewerStreamPacer(1, link);
      link.roundTrip(rttMs, 0);
      const inFlight: Array<{ sequence: number; ackAt: number; wireDelayMs: number }> = [];
      let seq = 0;
      let wireFreeAt = 0;
      let needKey = true;
      let resumePeakDelayMs = 0;

      const drain = (now: number, trackResume: boolean) => {
        while (inFlight[0] && inFlight[0].ackAt <= now) {
          const ack = inFlight.shift()!;
          pacer.onAck(1, ack.sequence, ack.ackAt);
          if (trackResume) resumePeakDelayMs = Math.max(resumePeakDelayMs, ack.wireDelayMs);
        }
      };

      const send = (now: number, bytes: number) => {
        const key = needKey || pacer.readyForKey;
        const s = ++seq;
        if (pacer.admit({ epoch: 1, sequence: s, key, bytes }, now, false)) {
          needKey = false;
          wireFreeAt = Math.max(now, wireFreeAt) + (bytes * 8_000) / bottleneckBps;
          inFlight.push({
            sequence: s,
            ackAt: wireFreeAt + rttMs,
            wireDelayMs: wireFreeAt + rttMs - now,
          });
        }
      };

      for (let now = 20; now <= 600; now += 20) {
        drain(now, false);
        const cap = link.capBps ?? MEDIA_MAX_BITRATE_BPS;
        const delta = Math.round((cap * 0.8) / 400);
        send(now, needKey ? delta * 4 : delta);
      }
      for (let now = 1_100; now < 10_000; now += 500) {
        drain(now, false);
        send(now, 1_000);
      }
      drain(10_000, false);
      const capAtResume = link.capBps ?? MEDIA_MAX_BITRATE_BPS;
      expect(capAtResume).toBeLessThan(8_000_000);

      for (let now = 10_020; now <= 15_000; now += 20) {
        drain(now, true);
        const cap = link.capBps ?? MEDIA_MAX_BITRATE_BPS;
        send(now, Math.round((cap * 0.8) / 400));
      }
      drain(17_000, true);
      expect(resumePeakDelayMs).toBeLessThan(300);
    }
  });

  it("breaks large-keyframe (12x) credit loops and recovers promptly when bottleneck bandwidth expands", () => {
    function runChronological(opts: {
      bottleneckBps: number;
      fps: number;
      util: number;
      keyMult: number;
      durationMs: number;
      expandAtMs?: number;
      expandToBps?: number;
    }) {
      const rttMs = 80;
      const stepMs = 1_000 / opts.fps;
      const link = new MediaLinkEstimator();
      const pacer = new ViewerStreamPacer(1, link);
      link.roundTrip(rttMs, 0);
      const inFlight: Array<{ sequence: number; ackAt: number }> = [];
      let seq = 0;
      let wireFreeAt = 0;
      let acked = 0;
      let total = 0;
      let keyframes = 0;
      let needKey = true;

      const drain = (now: number) => {
        while (inFlight[0] && inFlight[0].ackAt <= now) {
          const ack = inFlight.shift()!;
          pacer.onAck(1, ack.sequence, ack.ackAt);
          acked += 1;
        }
      };

      for (let now = stepMs; now <= opts.durationMs; now += stepMs) {
        total += 1;
        drain(now);
        pacer.sweep(now, false);
        const bw =
          opts.expandAtMs !== undefined && now >= opts.expandAtMs
            ? opts.expandToBps!
            : opts.bottleneckBps;
        const cap = link.capBps ?? MEDIA_MAX_BITRATE_BPS;
        const key = needKey || pacer.readyForKey;
        const deltaBytes = Math.round((cap * opts.util) / (8 * opts.fps));
        const bytes = key ? deltaBytes * opts.keyMult : deltaBytes;
        const s = ++seq;
        if (pacer.admit({ epoch: 1, sequence: s, key, bytes }, now, false)) {
          if (key) keyframes += 1;
          needKey = false;
          wireFreeAt = Math.max(now, wireFreeAt) + (bytes * 8_000) / bw;
          inFlight.push({ sequence: s, ackAt: wireFreeAt + rttMs });
        }
      }
      drain(opts.durationMs + 2_000);
      return { acked, total, keyframes, finalCapBps: link.capBps ?? MEDIA_MAX_BITRATE_BPS };
    }

    // 12x keyframes at 9 Mbps, 30 fps, 100% utilization must not trap in keyframe-only stalls.
    const largeKey = runChronological({
      bottleneckBps: 9_000_000,
      fps: 30,
      util: 1.0,
      keyMult: 12,
      durationMs: 30_000,
    });
    expect(largeKey.acked).toBeGreaterThanOrEqual(820);
    expect(largeKey.keyframes).toBeLessThanOrEqual(10);

    // Bandwidth expanding from 3 Mbps -> 15 Mbps at 15 s must recover cleanly by 30 s
    // without duplicate draining-ACK cuts compounding relaxation backoff.
    const expanded = runChronological({
      bottleneckBps: 3_000_000,
      fps: 50,
      util: 0.9,
      keyMult: 4,
      durationMs: 30_000,
      expandAtMs: 15_000,
      expandToBps: 15_000_000,
    });
    expect(expanded.finalCapBps).toBeGreaterThanOrEqual(12_000_000);
    expect(expanded.acked / expanded.total).toBeGreaterThanOrEqual(0.97);
    expect(expanded.keyframes).toBeLessThanOrEqual(4);
  });

  it("avoids low-RTT congestion sawtooth on a throughput-capped link (e.g. nearby tunnel or Wi-Fi)", () => {
    const rttMs = 12; // < 20 ms base RTT (triggers LAN initial cap)
    const bottleneckBps = 5_500_000;
    const fps = 60;
    const stepMs = 1_000 / fps;
    const link = new MediaLinkEstimator();
    const pacer = new ViewerStreamPacer(1, link);
    link.roundTrip(rttMs, 0);
    expect(link.capBps).toBe(18_000_000);

    const inFlight: Array<{ sequence: number; ackAt: number }> = [];
    let seq = 0;
    let wireFreeAt = 0;
    let acked = 0;
    let total = 0;
    let keyframes = 0;
    let keyframesAfterSettle = 0;
    let needKey = true;

    const drain = (now: number) => {
      while (inFlight[0] && inFlight[0].ackAt <= now) {
        const ack = inFlight.shift()!;
        pacer.onAck(1, ack.sequence, ack.ackAt);
        acked += 1;
      }
    };

    for (let now = stepMs; now <= 20_000; now += stepMs) {
      total += 1;
      drain(now);
      pacer.sweep(now, false);
      const cap = link.capBps ?? MEDIA_MAX_BITRATE_BPS;
      const key = needKey || pacer.readyForKey;
      const deltaBytes = Math.round((cap * 0.9) / (8 * fps));
      const bytes = key ? deltaBytes * 4 : deltaBytes;
      const s = ++seq;
      if (pacer.admit({ epoch: 1, sequence: s, key, bytes }, now, false)) {
        if (key) {
          keyframes += 1;
          if (now >= 1_000) keyframesAfterSettle += 1;
        }
        needKey = false;
        wireFreeAt = Math.max(now, wireFreeAt) + (bytes * 8_000) / bottleneckBps;
        inFlight.push({ sequence: s, ackAt: wireFreeAt + rttMs });
      }
    }
    drain(22_000);
    // After the brief 18 Mbps -> 5.5 Mbps startup settle, low-RTT congestion must back off
    // cleanly instead of sawtoothing every ~1 s (previously ~18+ keyframes).
    expect(keyframes).toBeLessThanOrEqual(6);
    expect(keyframesAfterSettle).toBeLessThanOrEqual(2);
    expect(acked / total).toBeGreaterThanOrEqual(0.95);
    expect(link.capBps ?? MEDIA_MAX_BITRATE_BPS).toBeLessThanOrEqual(7_000_000);
  });

  it("does not crash a high-capacity link on a small app-limited jitter burst", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(15, 0);
    expect(link.capBps).toBe(18_000_000);

    // Two tiny 5 KB frames on an idle/lightly scrolling page hit a 200 ms jitter spike.
    link.sent(1, 1, 5_000, 100);
    link.ack(1, 1, 315); // queue = 200 ms -> observes queue
    link.sent(1, 2, 5_000, 320);
    link.ack(1, 2, 740); // queue = 405 ms -> confirms queue with only 5 KB delivered
    // Must take a gentle proportional 0.7x cut (12.6 Mbps), NOT collapse to ~100 kbps.
    expect(link.capBps).toBe(12_600_000);
  });

  it("keeps 3x mobile/foldable viewports at 2x 60 fps until bitrate sustains 60 fps past 2x", () => {
    // iPhone Duo unfolded pane: 669x845 logical (@3x = 2007x2535, @2x = 1338x1690).
    // At 8 Mbps: 2x (1690) sustains 60 fps (6.78 Mbps), while 3x (2535) would drop to 30 fps (15.25 Mbps needed for 60).
    expect(motionFirstLongSide(8_000_000, 669, 845, 640, 1280, 2535, 1690)).toBe(1690);
    // At 12 Mbps: 2240 sustains 60 fps (11.92 Mbps), while 2535 does not.
    expect(motionFirstLongSide(12_000_000, 669, 845, 640, 1280, 2535, 1690)).toBe(2240);
    // At 16 Mbps: full 3x (2535) sustains 60 fps (15.25 Mbps).
    expect(motionFirstLongSide(16_000_000, 669, 845, 640, 1280, 2535, 1690)).toBe(2535);
    // At 4 Mbps: 2x (1690) fits at 30 fps (3.39 Mbps), so holds crisp 2x instead of jumping above 2x.
    expect(motionFirstLongSide(4_000_000, 669, 845, 640, 1280, 2535, 1690)).toBe(1690);
  });

  it("keeps the unproven ceiling intact after an unmeasured credit-exhaustion backoff during sparse app-limited recovery", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(5, 0);
    expect(link.capBps).toBe(18_000_000);

    // Unmeasured credit exhaustion cuts cap proportionally from 18 Mbps -> 13.5 Mbps.
    link.noteCreditExhausted(50, true);
    expect(link.capBps).toBe(13_500_000);

    // Sparse 1 KB app-limited ACKs can recover toward the unproven 18 Mbps ceiling,
    // but must NEVER unlock the 20 Mbps maximum without saturated bandwidth proof.
    let now = 100;
    for (let seq = 1; seq <= 20; seq += 1) {
      link.sent(1, seq, 1_000, now);
      now += 5;
      link.ack(1, seq, now);
      now += 100;
    }
    expect(link.capBps).not.toBeNull();
    expect(link.capBps!).toBeLessThanOrEqual(18_000_000);
  });
});
