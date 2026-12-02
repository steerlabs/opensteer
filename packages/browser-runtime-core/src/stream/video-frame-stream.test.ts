import { describe, expect, it, vi } from "vitest";
import { BrowserSurfaceIdSchema, type BrowserBinaryFrameHeader } from "@opensteer/protocol/browser";
import { VideoFrameStream } from "./video-frame-stream.js";
import type { BrowserFrame } from "./frame.js";

const surfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000001");

function makeH264Header(
  frameId: number,
  key: boolean,
  generation: number,
  seq: number,
): BrowserBinaryFrameHeader {
  return {
    encoding: "h264",
    codec: "avc1.640033",
    key,
    generation,
    seq,
    pts: frameId * 16_666,
    frameId,
    surfaceId,
    geometryRevision: 1,
    viewportWidth: 1280,
    viewportHeight: 800,
    rasterWidth: 2560,
    rasterHeight: 1600,
  };
}

function makeJpegFrame(frameId: number): BrowserFrame {
  return {
    header: {
      encoding: "jpeg",
      frameId,
      surfaceId,
      geometryRevision: 1,
      viewportWidth: 1280,
      viewportHeight: 800,
      rasterWidth: 1280,
      rasterHeight: 800,
    },
    data: Buffer.from([0xff, 0xd8, 0xff, frameId]),
  };
}

describe("VideoFrameStream", () => {
  it("opens a new monotonic wire generation starting at seq = 1 on every IDR and drops pre-IDR deltas", async () => {
    const sent: BrowserFrame[] = [];
    const onNeedKeyframe = vi.fn();
    const stream = new VideoFrameStream({
      sendFrame: async (frame) => {
        sent.push(frame);
      },
      onNeedKeyframe,
    });

    // Delta before first IDR is silently dropped.
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: false,
        data: Buffer.from([0, 0, 0, 1, 0x41]),
        makeHeader: (gen, seq) => makeH264Header(1, false, gen, seq),
      }),
    ).toBe(false);

    // First IDR opens generation 1, seq 1; subsequent deltas increment seq contiguously.
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: true,
        data: Buffer.from([0, 0, 0, 1, 0x65]),
        makeHeader: (gen, seq) => makeH264Header(2, true, gen, seq),
      }),
    ).toBe(true);
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: false,
        data: Buffer.from([0, 0, 0, 1, 0x41]),
        makeHeader: (gen, seq) => makeH264Header(3, false, gen, seq),
      }),
    ).toBe(true);

    // Second IDR (even with same encoderGeneration!) opens wire generation 2, seq 1.
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: true,
        data: Buffer.from([0, 0, 0, 1, 0x65]),
        makeHeader: (gen, seq) => makeH264Header(4, true, gen, seq),
      }),
    ).toBe(true);

    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent.map((f) => [f.header.generation, f.header.seq, f.header.key])).toEqual([
      [1, 1, true],
      [1, 2, false],
      [2, 1, true],
    ]);
    expect(onNeedKeyframe).not.toHaveBeenCalled();
  });

  it("drops the remainder of a GOP on queue overflow, requests a keyframe, and preserves JPEG frameId ordering", async () => {
    const gates: Array<() => void> = [];
    const sent: BrowserFrame[] = [];
    const onNeedKeyframe = vi.fn();
    const stream = new VideoFrameStream({
      maxQueuedFrames: 2,
      sendFrame: async (frame) => {
        await new Promise<void>((resolve) => {
          gates.push(() => {
            sent.push(frame);
            resolve();
          });
        });
      },
      onNeedKeyframe,
    });

    // Frame 1 (IDR) starts sending immediately (in-flight, not counted in pending queue).
    stream.enqueueVideo({
      encoderGeneration: 1,
      key: true,
      data: Buffer.from([0, 0, 0, 1, 0x65]),
      makeHeader: (gen, seq) => makeH264Header(1, true, gen, seq),
    });
    // Queue fills with seq 2 and seq 3 (maxQueuedFrames = 2).
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: false,
        data: Buffer.from([0, 0, 0, 1, 0x41]),
        makeHeader: (gen, seq) => makeH264Header(2, false, gen, seq),
      }),
    ).toBe(true);
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: false,
        data: Buffer.from([0, 0, 0, 1, 0x41]),
        makeHeader: (gen, seq) => makeH264Header(3, false, gen, seq),
      }),
    ).toBe(true);

    // Frame 4 overflows the queue: drops queued video frames from that GOP and calls onNeedKeyframe.
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: false,
        data: Buffer.from([0, 0, 0, 1, 0x41]),
        makeHeader: (gen, seq) => makeH264Header(4, false, gen, seq),
      }),
    ).toBe(false);
    expect(onNeedKeyframe).toHaveBeenCalledTimes(1);

    // A settle JPEG (frameId 5) followed by a recovery IDR (frameId 6) preserve wire frameId order.
    stream.enqueueStill(makeJpegFrame(5));
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: true,
        data: Buffer.from([0, 0, 0, 1, 0x65]),
        makeHeader: (gen, seq) => makeH264Header(6, true, gen, seq),
      }),
    ).toBe(true);

    while (gates.length > 0) {
      gates.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(
      sent.map((f) => [f.header.encoding, f.header.frameId, f.header.generation, f.header.seq]),
    ).toEqual([
      ["h264", 1, 1, 1],
      ["jpeg", 5, undefined, undefined],
      ["h264", 6, 2, 1],
    ]);
  });

  it("drops rest of GOP and requests keyframe when sendFrame rejects", async () => {
    const onNeedKeyframe = vi.fn();
    let failNext = true;
    const sent: BrowserFrame[] = [];
    const stream = new VideoFrameStream({
      sendFrame: async (frame) => {
        if (failNext) {
          failNext = false;
          throw new Error("socket congested");
        }
        sent.push(frame);
      },
      onNeedKeyframe,
    });

    stream.enqueueVideo({
      encoderGeneration: 1,
      key: true,
      data: Buffer.from([0, 0, 0, 1, 0x65]),
      makeHeader: (gen, seq) => makeH264Header(1, true, gen, seq),
    });
    stream.enqueueVideo({
      encoderGeneration: 1,
      key: false,
      data: Buffer.from([0, 0, 0, 1, 0x41]),
      makeHeader: (gen, seq) => makeH264Header(2, false, gen, seq),
    });

    await vi.waitFor(() => expect(onNeedKeyframe).toHaveBeenCalledTimes(1));
    // Delta while awaiting key is dropped; next IDR opens generation 2 seq 1.
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: false,
        data: Buffer.from([0, 0, 0, 1, 0x41]),
        makeHeader: (gen, seq) => makeH264Header(3, false, gen, seq),
      }),
    ).toBe(false);
    expect(
      stream.enqueueVideo({
        encoderGeneration: 1,
        key: true,
        data: Buffer.from([0, 0, 0, 1, 0x65]),
        makeHeader: (gen, seq) => makeH264Header(4, true, gen, seq),
      }),
    ).toBe(true);

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.header).toMatchObject({ frameId: 4, generation: 2, seq: 1, key: true });
  });
});
