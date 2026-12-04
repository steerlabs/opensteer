import { describe, expect, it } from "vitest";
import { ViewerStreamPacer } from "./pacing.js";
import { MediaLinkEstimator } from "./rate.js";
import { MediaGopRing, type CachedMediaFrame } from "./ring.js";
import {
  MediaCodec,
  MediaFrameFlags,
  MediaRecordType,
  encodeControlRecord,
  encodeFrameRecord,
  readFrameHeader,
} from "./wire.js";

function pushFrame(
  ring: MediaGopRing,
  epoch: number,
  sequence: number,
  keySequence: number,
  key: boolean,
  size = 10_000,
): CachedMediaFrame {
  const bytes = encodeFrameRecord(
    {
      flags: key ? MediaFrameFlags.KEY : MediaFrameFlags.NONE,
      codec: MediaCodec.H264_ANNEX_B,
      stream: 1,
      epoch,
      sequence,
      keySequence,
      ptsMicros: sequence * 16_666,
      width: 1280,
      height: 720,
    },
    new Uint8Array(size),
  );
  ring.push(readFrameHeader(bytes), bytes);
  return { epoch, sequence, keySequence, key, bytes };
}

describe("ViewerStreamPacer", () => {
  it("replays GOP with REPLAY_THROUGH, skips slow viewers cleanly, and resumes on ACK drain", () => {
    const link = new MediaLinkEstimator();
    const ring = new MediaGopRing();
    const cfg = encodeControlRecord({
      type: MediaRecordType.CONFIG,
      stream: 1,
      body: {
        epoch: 1,
        codec: MediaCodec.H264_ANNEX_B,
        viewportWidth: 1280,
        viewportHeight: 720,
        captureWidth: 1280,
        captureHeight: 720,
        deviceScaleFactor: 1,
        geometryRevision: 1,
      },
    });
    ring.setConfig(1, cfg);
    pushFrame(ring, 1, 1, 1, true, 10_000);
    pushFrame(ring, 1, 2, 1, false, 10_000);

    const pacer = new ViewerStreamPacer(1, link, {
      maxOutstandingFrames: 2,
      maxCreditBytes: 1_000_000,
      maxCreditAgeCeilingMs: 1_500,
      creditAgeSlackMs: 250,
      replayBudgetMs: 1_500,
      deliveryEstimateLifetimeMs: 30_000,
      unmeasuredReplayBytes: 512_000,
      slowViewerCloseMs: 15_000,
      maxDiscardedFrames: 64,
    });

    // Joiner gets CONFIG + REPLAY_THROUGH + both cached frames
    const joined = pacer.beginFromRing(ring, 100);
    expect(joined.started).toBe(true);
    expect(joined.configRecord).toBe(cfg);
    expect(joined.replayThrough).toEqual({ epoch: 1, sequence: 2 });
    expect(joined.frames.map((f) => f.sequence)).toEqual([1, 2]);

    // Ack drains catch-up lane
    pacer.onAck(1, 2, ring, 120);
    expect(pacer.replaying).toBe(false);
    expect(pacer.outstandingCount).toBe(0);

    // Send 2 live frames without acking -> 3rd frame causes slow-viewer skip
    const f3 = pushFrame(ring, 1, 3, 1, false, 10_000);
    const f4 = pushFrame(ring, 1, 4, 1, false, 10_000);
    const f5 = pushFrame(ring, 1, 5, 1, false, 10_000);
    expect(pacer.onLiveFrame(f3, ring, 200).frames.map((f) => f.sequence)).toEqual([3]);
    expect(pacer.onLiveFrame(f4, ring, 220).frames.map((f) => f.sequence)).toEqual([4]);
    const stalled = pacer.onLiveFrame(f5, ring, 240);
    expect(stalled.stalled).toBe(true);
    expect(pacer.waitingForKey).toBe(true);

    // When viewer drains outstanding frames (ack 4), pacer replays from ring automatically
    const recovered = pacer.onAck(1, 4, ring, 300);
    expect(recovered.replayThrough).toEqual({ epoch: 1, sequence: 5 });
    expect(recovered.frames.length).toBeGreaterThan(0);
    expect(pacer.waitingForKey).toBe(false);
  });

  it("coalesces KEYREQ resets and drains discarded acks safely", () => {
    const link = new MediaLinkEstimator();
    const ring = new MediaGopRing();
    const pacer = new ViewerStreamPacer(1, link);

    const f1 = pushFrame(ring, 1, 1, 1, true, 10_000);
    expect(pacer.onLiveFrame(f1, ring, 100).frames.length).toBe(1);

    expect(pacer.onKeyframeRequest(150)).toEqual({ accepted: true, overflowed: false });
    // Second request inside retry window is coalesced
    expect(pacer.onKeyframeRequest(300)).toEqual({ accepted: false, overflowed: false });
    // Late ack for discarded frame 1 does not crash or falsely credit new frames
    const ackRes = pacer.onAck(1, 1, ring, 320);
    expect(ackRes.frames).toEqual([]);
  });

  it("P0-1: exits replay mode immediately on reaching ring tail and delivers subsequent live IDRs", () => {
    const link = new MediaLinkEstimator();
    const ring = new MediaGopRing();
    pushFrame(ring, 1, 1, 1, true, 5_000);
    pushFrame(ring, 1, 2, 1, false, 5_000);
    pushFrame(ring, 1, 3, 1, false, 5_000);

    const pacer = new ViewerStreamPacer(1, link);
    const joined = pacer.beginFromRing(ring, 100);
    expect(joined.frames.map((f) => f.sequence)).toEqual([1, 2, 3]);
    // Must exit replay mode even while frames 1..3 are still outstanding (unacked).
    expect(pacer.replaying).toBe(false);
    expect(pacer.outstandingCount).toBe(3);

    // When a new IDR arrives and resets the ring to length 1, viewer receives it cleanly.
    const f4Key = pushFrame(ring, 1, 4, 4, true, 5_000);
    expect(ring.length).toBe(1);
    const live = pacer.onLiveFrame(f4Key, ring, 120);
    expect(live.frames.map((f) => f.sequence)).toEqual([4]);
  });

  it("P0-11: does not swallow replay/live ACKs when discarded pre-KEYREQ frames have higher sequences", () => {
    const link = new MediaLinkEstimator();
    const ring = new MediaGopRing();
    const pacer = new ViewerStreamPacer(1, link);

    const f10 = pushFrame(ring, 1, 10, 10, true, 5_000);
    const f11 = pushFrame(ring, 1, 11, 10, false, 5_000);
    pacer.onLiveFrame(f10, ring, 100);
    pacer.onLiveFrame(f11, ring, 110);

    // Decoder error triggers KEYREQ -> sequences 10, 11 move to discarded.
    expect(pacer.onKeyframeRequest(120)).toEqual({ accepted: true, overflowed: false });

    // Producer restarts in epoch 2 with sequence resetting to 1 (P0-4) or replays lower seq.
    pacer.onEpochChanged(2);
    const e2f1 = pushFrame(ring, 2, 1, 1, true, 5_000);
    const e2f2 = pushFrame(ring, 2, 2, 1, false, 5_000);
    expect(pacer.onLiveFrame(e2f1, ring, 130).frames.map((f) => f.sequence)).toEqual([1]);
    expect(pacer.onLiveFrame(e2f2, ring, 140).frames.map((f) => f.sequence)).toEqual([2]);
    expect(pacer.outstandingCount).toBe(2);

    // Cumulative ACK for (epoch 2, seq 2) clears both outstanding frames cleanly.
    pacer.onAck(2, 2, ring, 160);
    expect(pacer.outstandingCount).toBe(0);
    expect(pacer.bytesInFlight).toBe(0);
  });
});
