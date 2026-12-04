import { describe, expect, it } from "vitest";
import { MediaGopRing } from "./ring.js";
import {
  MediaCodec,
  MediaFrameFlags,
  encodeControlRecord,
  encodeFrameRecord,
  MediaRecordType,
  readFrameHeader,
} from "./wire.js";

function makeFrame(
  epoch: number,
  sequence: number,
  keySequence: number,
  key: boolean,
  size = 32,
  codec: 1 | 2 = MediaCodec.H264_ANNEX_B,
) {
  const bytes = encodeFrameRecord(
    {
      flags: key ? MediaFrameFlags.KEY : MediaFrameFlags.NONE,
      codec,
      stream: 1,
      epoch,
      sequence,
      keySequence,
      ptsMicros: sequence * 16_666,
      width: 1280,
      height: 720,
    },
    new Uint8Array(size).fill(sequence & 0xff),
  );
  return { header: readFrameHeader(bytes), bytes };
}

describe("MediaGopRing", () => {
  it("supports delta resume within the active GOP and full IDR replay otherwise", () => {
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

    // Delta before first IDR is ignored
    const orphan = makeFrame(1, 1, 0, false);
    expect(ring.push(orphan.header, orphan.bytes)).toEqual({ overflowed: false });
    expect(ring.length).toBe(0);

    const f10 = makeFrame(1, 10, 10, true, 64);
    const f11 = makeFrame(1, 11, 10, false, 16);
    const f12 = makeFrame(1, 12, 10, false, 16);
    ring.push(f10.header, f10.bytes);
    ring.push(f11.header, f11.bytes);
    ring.push(f12.header, f12.bytes);
    expect(ring.length).toBe(3);

    // Reconnecting viewer already has seq 12 -> caught up immediately
    expect(ring.planResume({ epoch: 1, sequence: 12 })).toEqual({
      kind: "delta",
      startIndex: 3,
      caughtUp: true,
    });
    // Viewer has seq 10 -> sends deltas starting at index 1 (seq 11, 12)
    expect(ring.planResume({ epoch: 1, sequence: 10 })).toEqual({
      kind: "delta",
      startIndex: 1,
      caughtUp: false,
    });
    // Viewer from old epoch -> full replay from IDR with CONFIG and replayThrough=12
    expect(ring.planResume({ epoch: 0, sequence: 9 })).toEqual({
      kind: "full",
      configRecord: cfg,
      epoch: 1,
      replayThrough: 12,
      totalBytes: f10.bytes.byteLength + f11.bytes.byteLength + f12.bytes.byteLength,
    });
  });

  it("retains depth 1 automatically for JPEG streams and resets cleanly on overflow", () => {
    const ring = new MediaGopRing(200, 10);
    const j1 = makeFrame(1, 1, 1, false, 50, MediaCodec.JPEG);
    const j2 = makeFrame(1, 2, 2, false, 50, MediaCodec.JPEG);
    ring.push(j1.header, j1.bytes);
    ring.push(j2.header, j2.bytes);
    expect(ring.length).toBe(1);
    expect(ring.last()?.sequence).toBe(2);

    const huge = makeFrame(1, 3, 3, true, 250);
    expect(ring.push(huge.header, huge.bytes)).toEqual({ overflowed: true });
    expect(ring.length).toBe(0);
  });

  it("P0-2(c): refuses delta resume when have.instanceId does not match the active stream instance", () => {
    const ring = new MediaGopRing();
    const f1 = makeFrame(1, 1, 1, true, 32);
    const f2 = makeFrame(1, 2, 1, false, 16);
    ring.push(f1.header, f1.bytes);
    ring.push(f2.header, f2.bytes);

    expect(ring.planResume({ epoch: 1, sequence: 2, instanceId: "inst-new" }, "inst-new")).toEqual({
      kind: "delta",
      startIndex: 2,
      caughtUp: true,
    });
    expect(
      ring.planResume({ epoch: 1, sequence: 2, instanceId: "inst-old" }, "inst-new"),
    ).toMatchObject({
      kind: "full",
      epoch: 1,
      replayThrough: 2,
    });
  });
});
