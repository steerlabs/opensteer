import { describe, expect, it } from "vitest";
import { ViewerStreamPacer, type PacedFrame, type ViewerPacingLimits } from "./pacing.js";
import { MediaLinkEstimator } from "./rate.js";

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

describe("ViewerStreamPacer", () => {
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
});
