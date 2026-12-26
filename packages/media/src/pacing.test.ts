import { describe, expect, it } from "vitest";
import { ViewerStreamPacer, type PacedFrame, type ViewerPacingLimits } from "./pacing.js";
import { MEDIA_MAX_BITRATE_BPS, MediaLinkEstimator } from "./rate.js";

const limits: ViewerPacingLimits = {
  maxOutstandingFrames: 2,
  maxCreditBytes: 1_000_000,
  maxCreditAgeCeilingMs: 1_500,
  creditAgeSlackMs: 250,
  stuckMs: 15_000,
  maxDiscardedFrames: 64,
};

function frame(epoch: number, sequence: number, key: boolean, bytes = 10_000): PacedFrame {
  return { epoch, sequence, key, bytes };
}

/**
 * A link measured on another stream: its round trip, its bottleneck, and the latest
 * delivery (an application-limited sample when lower). The samples land by `3 * rttMs`.
 */
function measuredLink(
  rttMs: number,
  bytesPerMs: number,
  latestBytesPerMs = bytesPerMs,
): MediaLinkEstimator {
  const link = new MediaLinkEstimator();
  link.roundTrip(rttMs, 0);
  const deliver = (sequence: number, bytes: number, sentAtMs: number) => {
    link.sent(99, sequence, bytes, sentAtMs);
    link.ack(99, sequence, sentAtMs + rttMs);
  };
  deliver(1, 1_000, 0);
  deliver(2, bytesPerMs * rttMs, rttMs);
  deliver(3, latestBytesPerMs * rttMs, 2 * rttMs);
  return link;
}

describe("ViewerStreamPacer", () => {
  it("schedules aged credit, successive stall cuts and closure only for a broken chain", () => {
    const link = new MediaLinkEstimator();
    const pacer = new ViewerStreamPacer(1, link, limits);
    pacer.admit(frame(1, 1, true), 0, false);
    expect(pacer.nextSweepAt(0)).toBe(Infinity);
    pacer.onEpochChanged(2);
    expect(pacer.nextSweepAt(0)).toBe(651);
    pacer.sweep(651, false);
    expect(pacer.nextSweepAt(651)).toBe(1200);
    let now = 651;
    for (let i = 0; i < 20 && !pacer.isStuck(now); i++) {
      const at = pacer.nextSweepAt(now);
      expect(at).toBeGreaterThan(now);
      now = at;
      pacer.sweep(now, false);
    }
    expect(now).toBe(651 + limits.stuckMs);
    expect(pacer.isStuck(now)).toBe(true);
    pacer.resetInFlight();
    expect(pacer.nextSweepAt(now)).toBe(Infinity);
  });

  it("admits nothing before the first keyframe", () => {
    const pacer = new ViewerStreamPacer(1, new MediaLinkEstimator(), limits);
    expect(pacer.readyForKey).toBe(true);
    expect(pacer.admit(frame(1, 1, false), 100, false)).toBe(false);
    expect(pacer.admit(frame(1, 2, true), 110, false)).toBe(true);
    expect(pacer.admit(frame(1, 3, false), 120, false)).toBe(true);
    expect(pacer.waitingForKey).toBe(false);
  });

  it("skips to the next keyframe when out of credit, never a backlog, and is ready again once drained", () => {
    const pacer = new ViewerStreamPacer(1, new MediaLinkEstimator(), limits);
    expect(pacer.admit(frame(1, 1, true), 100, false)).toBe(true);
    expect(pacer.admit(frame(1, 2, false), 110, false)).toBe(true);
    // Two frames outstanding fill the window: the third is refused and the viewer skips.
    expect(pacer.admit(frame(1, 3, false), 120, false)).toBe(false);
    expect(pacer.waitingForKey).toBe(true);
    expect(pacer.readyForKey).toBe(false);
    // Deltas that follow are never queued for later.
    expect(pacer.admit(frame(1, 4, false), 130, false)).toBe(false);

    expect(pacer.onAck(1, 2, 200)).toBe(true);
    expect(pacer.readyForKey).toBe(true);
    // Frames 3 and 4 are gone for good; the next keyframe is the first thing sent.
    expect(pacer.admit(frame(1, 5, false), 210, false)).toBe(false);
    expect(pacer.admit(frame(1, 6, true), 220, false)).toBe(true);
    expect(pacer.waitingForKey).toBe(false);
  });

  it("skips when the socket is congested even with credit left", () => {
    const pacer = new ViewerStreamPacer(1, new MediaLinkEstimator(), limits);
    expect(pacer.admit(frame(1, 1, true), 100, false)).toBe(true);
    expect(pacer.onAck(1, 1, 120)).toBe(true);
    expect(pacer.admit(frame(1, 2, false), 130, true)).toBe(false);
    expect(pacer.readyForKey).toBe(true);
    // A keyframe waits while the socket stays congested, and goes once it drains.
    expect(pacer.admit(frame(1, 3, true), 140, true)).toBe(false);
    expect(pacer.admit(frame(1, 4, true), 150, false)).toBe(true);
  });

  it("is stuck only while it makes no delivery progress", () => {
    const pacer = new ViewerStreamPacer(1, new MediaLinkEstimator(), limits);
    pacer.admit(frame(1, 1, true), 0, false);
    pacer.admit(frame(1, 2, false), 0, false);
    pacer.admit(frame(1, 3, false), 10, false);
    pacer.sweep(15_009, false);
    expect(pacer.isStuck(15_009)).toBe(false);
    expect(pacer.isStuck(15_010)).toBe(true);

    // Progress clears it; a drained viewer waiting on the producer is never stuck.
    pacer.onAck(1, 2, 15_020);
    expect(pacer.isStuck(40_000)).toBe(false);
    pacer.admit(frame(1, 4, true), 40_000, true);
    expect(pacer.isStuck(55_000)).toBe(true);
    pacer.sweep(40_100, false);
    expect(pacer.isStuck(60_000)).toBe(false);
  });

  it.each([1_500_000, 300_000])(
    "cuts a 20 Mbps stream to fit a %i bps bottleneck within 2.5 seconds",
    (bitrateBps) => {
      const link = new MediaLinkEstimator({
        initialBitrateBps: MEDIA_MAX_BITRATE_BPS,
        maximumBitrateBps: MEDIA_MAX_BITRATE_BPS,
      });
      const pacer = new ViewerStreamPacer(1, link, limits);
      const rttMs = 50;
      link.roundTrip(rttMs, 0);
      const sentAtMs = 100;
      const frameBytes = 90_000;
      expect(pacer.admit(frame(1, 1, true, frameBytes), sentAtMs, false)).toBe(true);
      expect(pacer.admit(frame(1, 2, false, 50_000), sentAtMs + 40, false)).toBe(false);

      const ackDelayMs = rttMs + (frameBytes * 8_000) / bitrateBps;
      pacer.sweep(sentAtMs + 500, false);
      expect(link.capBps).toBe(14_000_000);
      for (let elapsed = 600; elapsed < ackDelayMs; elapsed += 100) {
        pacer.sweep(sentAtMs + elapsed, false);
      }
      expect(link.capBps).toBeGreaterThan(bitrateBps);

      const ackAtMs = sentAtMs + ackDelayMs;
      expect(ackDelayMs).toBeLessThan(2_500);
      expect(pacer.onAck(1, 1, ackAtMs)).toBe(true);
      expect(link.capBps).toBe(Math.floor((frameBytes * 8_000 * 0.85) / ackDelayMs));
      expect(pacer.isStuck(ackAtMs)).toBe(false);
    },
  );

  it("coalesces KEYREQ resets and drains discarded acks safely", () => {
    const pacer = new ViewerStreamPacer(1, new MediaLinkEstimator());
    expect(pacer.admit(frame(1, 1, true), 100, false)).toBe(true);

    expect(pacer.onKeyframeRequest(150)).toEqual({ accepted: true, overflowed: false });
    expect(pacer.readyForKey).toBe(true);
    // Second request inside the retry window is coalesced.
    expect(pacer.onKeyframeRequest(300)).toEqual({ accepted: false, overflowed: false });
    // A late ack for the discarded frame frees nothing it should not.
    expect(pacer.onAck(1, 1, 320)).toBe(true);
    expect(pacer.outstandingCount).toBe(0);
  });

  it("does not swallow live ACKs when discarded pre-KEYREQ frames have higher sequences", () => {
    const pacer = new ViewerStreamPacer(1, new MediaLinkEstimator());
    pacer.admit(frame(1, 10, true, 5_000), 100, false);
    pacer.admit(frame(1, 11, false, 5_000), 110, false);
    expect(pacer.onKeyframeRequest(120)).toEqual({ accepted: true, overflowed: false });

    // Producer restarts in epoch 2 with sequence resetting to 1.
    pacer.onEpochChanged(2);
    expect(pacer.admit(frame(2, 1, true, 5_000), 130, false)).toBe(true);
    expect(pacer.admit(frame(2, 2, false, 5_000), 140, false)).toBe(true);
    expect(pacer.outstandingCount).toBe(2);

    pacer.onAck(2, 2, 160);
    expect(pacer.outstandingCount).toBe(0);
    expect(pacer.bytesInFlight).toBe(0);
  });

  it("keeps a round trip of frames in flight at 60 fps", () => {
    const pacer = new ViewerStreamPacer(1, measuredLink(107, 1_000));
    expect(pacer.admit(frame(1, 1, true), 400, false)).toBe(true);
    // Twelve frames span 183 ms, under the 107 ms round trip plus the age slack.
    for (let sequence = 2; sequence <= 12; sequence += 1) {
      expect(
        pacer.admit(frame(1, sequence, false, 2_000), 400 + (sequence - 1) * 16.7, false),
      ).toBe(true);
    }
    expect(pacer.outstandingCount).toBe(12);
  });

  it.each([131_072, 131_073, 200_000])(
    "grants a bounded continuous 32 KiB delta allowance behind an opening key of %i bytes until delivery or LAN RTT",
    (bytes) => {
      for (const rtt of [null, 80, 400]) {
        const link = new MediaLinkEstimator();
        if (rtt !== null) link.roundTrip(rtt, 0);
        const pacer = new ViewerStreamPacer(1, link);
        expect(pacer.admit(frame(1, 1, true, bytes), 0, false)).toBe(true);
        // Small opening deltas fit continuously across the 128 KiB boundary without forcing a 2nd keyframe.
        expect(pacer.admit(frame(1, 2, false, 16 * 1024), 16, false)).toBe(true);
        expect(pacer.admit(frame(1, 3, false, 16 * 1024), 32, false)).toBe(true);
        // A second keyframe or any delta past the 32 KiB startup allowance is still rejected.
        expect(pacer.admit(frame(1, 4, false, 1), 48, false)).toBe(false);
        expect(pacer.admit(frame(1, 5, true), 64, false)).toBe(false);
        expect(pacer.outstandingCount).toBe(3);
        expect(pacer.bytesInFlight).toBe(bytes + 32 * 1024);
        expect(pacer.onAck(1, 3, 95)).toBe(true);
        expect(pacer.readyForKey).toBe(true);

        // When deltas stay within the 32 KiB allowance, ACK keeps the stream decodable with no 2nd IDR.
        const continuousLink = new MediaLinkEstimator();
        if (rtt !== null) continuousLink.roundTrip(rtt, 0);
        const continuous = new ViewerStreamPacer(1, continuousLink);
        expect(continuous.admit(frame(1, 1, true, bytes), 0, false)).toBe(true);
        expect(continuous.admit(frame(1, 2, false, 4 * 1024), 16, false)).toBe(true);
        expect(continuous.admit(frame(1, 3, false, 4 * 1024), 32, false)).toBe(true);
        expect(continuous.waitingForKey).toBe(false);
        expect(continuous.onAck(1, 1, 95)).toBe(true);
        expect(continuous.admit(frame(1, 4, false, 4 * 1024), 96, false)).toBe(true);
        expect(continuous.waitingForKey).toBe(false);
      }
      const link = new MediaLinkEstimator();
      const pacer = new ViewerStreamPacer(1, link);
      expect(pacer.admit(frame(1, 1, true, bytes), 0, false)).toBe(true);
      link.roundTrip(8, 8);
      expect(pacer.admit(frame(1, 2, false, 128 * 1024), 16, false)).toBe(true);
    },
  );

  it("keeps an oversized IDR and its deltas decodable on a fast RTT before measuring bandwidth", () => {
    const link = new MediaLinkEstimator();
    link.roundTrip(8, 0);
    const pacer = new ViewerStreamPacer(1, link);
    expect(link.creditBytes(0, limits.maxCreditBytes)).toBe(128 * 1024);
    expect(pacer.admit(frame(1, 1, true, 200 * 1024), 0, false)).toBe(true);
    for (let seq = 2; seq <= 5; seq++) {
      expect(pacer.admit(frame(1, seq, false, 10 * 1024), (seq - 1) * 16, false)).toBe(true);
    }
    expect(pacer.waitingForKey).toBe(false);
    expect(pacer.bytesInFlight).toBe(240 * 1024);
    expect(pacer.onAck(1, 5, 145)).toBe(true);
    expect(pacer.admit(frame(1, 6, false, 10 * 1024), 150, false)).toBe(true);
  });

  it("bounds startup deltas by credit, age, congestion and frame count, without funding another key", () => {
    const opening = (maxOutstandingFrames = 60) => {
      const link = new MediaLinkEstimator();
      link.roundTrip(8, 0);
      const pacer = new ViewerStreamPacer(1, link, { ...limits, maxOutstandingFrames });
      expect(pacer.admit(frame(1, 1, true, 200 * 1024), 0, false)).toBe(true);
      return pacer;
    };
    const pacer = opening();
    expect(pacer.admit(frame(1, 2, false, 128 * 1024), 10, false)).toBe(true);
    expect(pacer.admit(frame(1, 3, false, 1), 20, false)).toBe(false);
    expect(opening().admit(frame(1, 2, true), 10, false)).toBe(false);
    expect(opening().admit(frame(1, 2, false), 259, false)).toBe(false);
    expect(opening().admit(frame(1, 2, false), 10, true)).toBe(false);
    expect(opening(1).admit(frame(1, 2, false), 10, false)).toBe(false);
  });

  it("takes the deltas after a keyframe larger than its credit when the link delivers it in time", () => {
    // A 4G link that recently sent little: 125,600 bytes of credit, 357,000 deliverable in the age budget.
    const link = measuredLink(107, 1_000, 200);
    expect(link.creditBytes(400, 1_048_576)).toBe(125_600);
    const pacer = new ViewerStreamPacer(1, link);
    expect(pacer.admit(frame(1, 1, true, 151_942), 400, false)).toBe(true);
    // The deltas are charged only for themselves: four fit, the fifth does not.
    for (let sequence = 2; sequence <= 5; sequence += 1) {
      expect(pacer.admit(frame(1, sequence, false, 29_796), 400 + (sequence - 1) * 33, false)).toBe(
        true,
      );
    }
    expect(pacer.admit(frame(1, 6, false, 29_796), 565, false)).toBe(false);
    expect(pacer.waitingForKey).toBe(true);
  });

  it("takes the next keyframe while a large one the link delivers in time is in flight", () => {
    // Another viewer joined or reset: the producer's keyframe reaches this viewer mid-stream.
    const pacer = new ViewerStreamPacer(1, measuredLink(107, 1_000, 200));
    expect(pacer.admit(frame(1, 1, true, 151_942), 400, false)).toBe(true);
    expect(pacer.admit(frame(1, 2, false, 20_000), 433, false)).toBe(true);
    expect(pacer.admit(frame(1, 3, true, 151_942), 450, false)).toBe(true);
    expect(pacer.waitingForKey).toBe(false);
  });

  it("charges the deltas for a keyframe the link cannot deliver within the age budget", () => {
    // A weak cell: 90,000 bytes of credit, 65,000 deliverable within 400 ms plus the slack.
    const slow = new ViewerStreamPacer(1, measuredLink(400, 100));
    expect(slow.admit(frame(1, 1, true, 80_000), 1_300, false)).toBe(true);
    expect(slow.admit(frame(1, 2, false, 15_000), 1_366, false)).toBe(false);

    const fits = new ViewerStreamPacer(1, measuredLink(400, 100));
    expect(fits.admit(frame(1, 1, true, 60_000), 1_300, false)).toBe(true);
    expect(fits.admit(frame(1, 2, false, 35_000), 1_366, false)).toBe(true);
  });

  it("allows a deliverable keyframe and deltas queued behind it to finish wire serialization before age-expiring", () => {
    // 400 ms RTT, 100 B/ms -> 650 ms age budget; a 60 KB keyframe takes 600 ms to serialize
    // (finishing at t = 1,900 ms) so its ACK cannot physically arrive before t = 2,300 ms.
    const pacer = new ViewerStreamPacer(1, measuredLink(400, 100));
    expect(pacer.admit(frame(1, 1, true, 60_000), 1_300, false)).toBe(true);
    expect(pacer.admit(frame(1, 2, false, 6_000), 1_400, false)).toBe(true);
    // At t = 2,200 ms (900 ms after send, 300 ms after key serialization finishes), still within
    // the 650 ms budget after departure; no premature skip-to-keyframe.
    expect(pacer.admit(frame(1, 3, false, 6_000), 2_200, false)).toBe(true);
    // Once the keyframe is ACKed at t = 2,300 ms, delta #2 (queued behind the key until 1,900 ms)
    // is still only 450 ms past departure at t = 2,350 ms.
    expect(pacer.onAck(1, 1, 2_300)).toBe(true);
    expect(pacer.admit(frame(1, 4, false, 6_000), 2_350, false)).toBe(true);
    // A true stall past departAtMs (1,900) + budgetMs (650) = 2,550 still trips age credit.
    expect(pacer.admit(frame(1, 5, false, 6_000), 2_600, false)).toBe(false);
    expect(pacer.waitingForKey).toBe(true);
  });

  it("clamps keyframe wire-departure lead on continuous all-keyframe streams", () => {
    // 200 ms RTT, 200 B/ms -> 450 ms budgetMs. Rapid 20 KB keys never let keyBytesInFlight hit 0,
    // yet departAtMs is clamped to nowMs + budgetMs so a stalled link still trips within 2*budgetMs.
    const pacer = new ViewerStreamPacer(1, measuredLink(200, 200));
    let t = 600;
    for (let seq = 1; seq <= 6; seq += 1) {
      expect(pacer.admit(frame(1, seq, true, 20_000), t, false)).toBe(true);
      t += 33;
    }
    // Without clamping, stacking 6 * 100 ms would push departure past t0 + 600 ms; with the
    // budgetMs clamp, frame 1 (sent at 600, departAtMs <= 1,050) must expire by 1,050 + 451 = 1,501.
    expect(pacer.withinCreditAge(1_501)).toBe(false);
  });

  it("bounds an all-keyframe stream by its byte credit", () => {
    // Unmeasured: 128 KiB. A JPEG may overdraw it once, never twice.
    const pacer = new ViewerStreamPacer(1, new MediaLinkEstimator());
    expect(pacer.admit(frame(1, 1, true, 100_000), 0, false)).toBe(true);
    expect(pacer.admit(frame(1, 2, true, 100_000), 33, false)).toBe(true);
    expect(pacer.admit(frame(1, 3, true, 100_000), 66, false)).toBe(false);
    expect(pacer.onAck(1, 1, 120)).toBe(true);
    expect(pacer.admit(frame(1, 4, true, 100_000), 133, false)).toBe(true);
  });

  it("exempts deliverable keys until their ACK, including across epochs", () => {
    const acked = measuredLink(107, 1_000, 200);
    const pacer = new ViewerStreamPacer(1, acked);
    expect(pacer.admit(frame(1, 1, true, 151_942), 400, false)).toBe(true);
    expect(pacer.onAck(1, 1, 500)).toBe(true);
    const credit = acked.creditBytes(510, 1_048_576);
    expect(pacer.admit(frame(1, 2, false, credit - 10_000), 510, false)).toBe(true);
    expect(pacer.admit(frame(1, 3, false, 20_000), 520, false)).toBe(false);

    const restarted = new ViewerStreamPacer(1, measuredLink(107, 1_000, 200));
    expect(restarted.admit(frame(1, 1, true, 151_942), 400, false)).toBe(true);
    restarted.onEpochChanged(2);
    expect(restarted.admit(frame(2, 1, true, 10_000), 410, false)).toBe(true);
    expect(restarted.admit(frame(2, 2, false, 100_000), 420, false)).toBe(true);
    expect(restarted.bytesInFlight).toBe(261_942);
    // Both keys fit the serialization budget, but the deltas exceed the 125,600 of credit.
    expect(restarted.admit(frame(2, 3, false, 30_000), 430, false)).toBe(false);
  });

  it("carries startup bytes through sequence restarts and samples all of them on one ACK", () => {
    const link = new MediaLinkEstimator();
    const pacer = new ViewerStreamPacer(1, link);
    expect(pacer.admit(frame(1, 99, true, 100_000), 0, false)).toBe(true);
    pacer.onEpochChanged(2);
    expect(pacer.admit(frame(2, 1, false), 10, false)).toBe(false);
    expect(pacer.admit(frame(2, 2, true, 100_000), 20, false)).toBe(true);
    for (let epoch = 3; epoch <= 6; epoch++) {
      pacer.onEpochChanged(epoch);
      expect(pacer.admit(frame(epoch, 1, true, 100_000), epoch * 10, false)).toBe(false);
      expect(pacer.bytesInFlight).toBe(200_000);
      expect(pacer.outstandingCount).toBe(2);
      expect(pacer.readyForKey).toBe(false);
    }
    expect(pacer.onAck(2, 2, 100)).toBe(true);
    expect(link.bandwidthBytesPerMs()).toBe(2_000);
    expect(pacer.bytesInFlight).toBe(0);
    expect(pacer.readyForKey).toBe(true);
    expect(pacer.admit(frame(6, 2, true), 101, false)).toBe(true);
    expect(pacer.onAck(1, 99, 110)).toBe(false);
    expect(pacer.outstandingCount).toBe(1);
  });

  it("keeps measured key serialization and age limits across a burst of resizes", () => {
    const pacer = new ViewerStreamPacer(1, measuredLink(107, 1_000, 200));
    // Each IDR fits the 357 ms age budget alone. Together they overdraw credit once.
    expect(pacer.admit(frame(1, 1, true, 200_000), 400, false)).toBe(true);
    pacer.onEpochChanged(2);
    expect(pacer.admit(frame(2, 1, true, 200_000), 410, false)).toBe(true);
    pacer.onEpochChanged(3);
    expect(pacer.admit(frame(3, 1, true, 200_000), 420, false)).toBe(false);
    expect(pacer.withinCreditAge(957)).toBe(true);
    expect(pacer.withinCreditAge(958)).toBe(false);
    expect(pacer.onAck(1, 1, 960)).toBe(true);
    expect(pacer.bytesInFlight).toBe(200_000);
    expect(pacer.admit(frame(3, 2, true), 961, false)).toBe(false);
    expect(pacer.onAck(2, 1, 970)).toBe(true);
    expect(pacer.admit(frame(3, 3, true), 971, false)).toBe(true);
  });

  it("requires an explicit reset to release aged credit without an ACK", () => {
    const link = new MediaLinkEstimator();
    const pacer = new ViewerStreamPacer(1, link);
    pacer.markConfigSent(1);
    expect(pacer.admit(frame(1, 1, true), 0, false)).toBe(true);
    pacer.onEpochChanged(2);
    expect(pacer.withinCreditAge(651)).toBe(false);
    expect(pacer.admit(frame(2, 1, true), 651, false)).toBe(false);
    pacer.resetInFlight();
    expect(pacer.isStuck(16_000)).toBe(false);
    expect(pacer.lastSentConfigEpoch).toBeNull();
    expect(pacer.bytesInFlight).toBe(0);
    expect(pacer.readyForKey).toBe(true);
    expect(pacer.onAck(1, 1, 16_010)).toBe(false);
    expect(pacer.admit(frame(3, 1, true), 16_020, false)).toBe(true);
    expect(pacer.onAck(3, 1, 16_030)).toBe(true);
    expect(link.bandwidthBytesPerMs()).toBe(1_000);
  });

  it("keeps the stuck timer armed after a partial cross-epoch ACK when older frames remain unacknowledged", () => {
    const link = new MediaLinkEstimator();
    const pacer = new ViewerStreamPacer(1, link);
    expect(pacer.admit(frame(1, 1, true, 100_000), 0, false)).toBe(true);
    pacer.onEpochChanged(2);
    expect(pacer.admit(frame(2, 1, true, 100_000), 20, false)).toBe(true);
    pacer.onEpochChanged(3);
    // Epoch 3 IDR exceeds remaining startup credit -> denied, waitingForKey = true, stuckSinceMs = 40.
    expect(pacer.admit(frame(3, 1, true, 100_000), 40, false)).toBe(false);
    // Partial ACK frees epoch 1 only; epoch 2 remains outstanding while waiting for key.
    expect(pacer.onAck(1, 1, 100)).toBe(true);
    expect(pacer.outstandingCount).toBe(1);
    expect(pacer.waitingForKey).toBe(true);
    // Subsequent deltas are skipped; periodic sweeps must eventually declare the viewer stuck.
    expect(pacer.admit(frame(3, 2, false, 4_000), 120, false)).toBe(false);
    pacer.sweep(5_000, false);
    expect(pacer.isStuck(5_000)).toBe(false);
    pacer.sweep(16_000, false);
    expect(pacer.isStuck(16_000)).toBe(true);
  });
});
