import { describe, expect, it } from "vitest";
import { MediaCredit, PendingSample } from "./credit.js";

describe("MediaCredit & PendingSample", () => {
  it("admits up to maxInFlightFrames and blocks on bytes, count, age, or encoder queue", () => {
    const credit = new MediaCredit({
      maxInFlightFrames: 3,
      maxInFlightBytes: 100_000,
      maxAckAgeMs: 500,
      maxEncoderQueue: 3,
    });

    expect(credit.canEncode(1000, 0)).toBe(true);
    expect(credit.canEncode(1000, 3)).toBe(false);

    credit.sent(1, 1, 40_000, 1000);
    expect(credit.canEncode(1100, 0)).toBe(true);
    credit.sent(1, 2, 40_000, 1050);
    expect(credit.canEncode(1100, 0)).toBe(true);
    credit.sent(1, 3, 10_000, 1100);
    // Count reached (3)
    expect(credit.canEncode(1100, 0)).toBe(false);

    // Cumulative ack through 2 frees frames 1 and 2
    const acked = credit.ack(1, 2, 1200);
    expect(acked).toEqual({ delayMs: 150, freedBytes: 80_000 });
    expect(credit.inFlightFrames).toBe(1);
    expect(credit.inFlightBytes).toBe(10_000);
    expect(credit.canEncode(1200, 0)).toBe(true);

    // Oldest frame (sent at 1100) aged > 500ms blocks further encodes
    expect(credit.canEncode(1601, 0)).toBe(false);
    // Byte saturation blocks once >= 100_000
    credit.sent(1, 4, 95_000, 1300);
    expect(credit.canEncode(1350, 0)).toBe(false);

    // Higher epoch ack drains prior epoch entries cleanly
    expect(credit.ack(2, 1, 1400)).toEqual({ delayMs: 100, freedBytes: 105_000 });
    expect(credit.inFlightFrames).toBe(0);
    expect(credit.inFlightBytes).toBe(0);
  });

  it("PendingSample always keeps newest raw sample and disposes superseded ones", () => {
    const disposed: number[] = [];
    const pending = new PendingSample<number>((n) => disposed.push(n));

    pending.replace(1);
    pending.replace(2);
    pending.replace(3);
    expect(disposed).toEqual([1, 2]);
    expect(pending.supersededCount).toBe(2);
    expect(pending.take()).toBe(3);
    expect(pending.hasPending).toBe(false);
    expect(pending.take()).toBeNull();

    pending.replace(4);
    pending.clear();
    expect(disposed).toEqual([1, 2, 4]);
  });

  it("allows high-RTT WAN uplinks to keep more than 3 frames in flight up to bytes and age bounds", () => {
    const credit = new MediaCredit();
    for (let seq = 1; seq <= 10; seq += 1) {
      expect(credit.canEncode(1_000 + seq * 16, 0)).toBe(true);
      credit.sent(1, seq, 20_000, 1_000 + seq * 16);
    }
    expect(credit.inFlightFrames).toBe(10);
    // Still gates tightly on local hardware encoder queue depth and ack age.
    expect(credit.canEncode(1_200, 3)).toBe(false);
    expect(credit.canEncode(1_600, 0)).toBe(false);
  });
});
