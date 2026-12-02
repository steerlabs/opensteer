import { describe, expect, it } from "vitest";
import {
  BrowserBinaryFrameHeaderSchema,
  BrowserClientMessageSchema,
  BrowserRuntimeSnapshotSchema,
  BrowserSurfaceIdSchema,
  BrowserViewerSnapshotSchema,
  decodeBrowserFrameEnvelope,
} from "./browser.js";

function encodeEnvelope(header: unknown, payload: Uint8Array): Uint8Array {
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + headerBytes.byteLength + payload.byteLength);
  new DataView(out.buffer).setUint32(0, headerBytes.byteLength, false);
  out.set(headerBytes, 4);
  out.set(payload, 4 + headerBytes.byteLength);
  return out;
}

const surfaceId = BrowserSurfaceIdSchema.parse("srf_00000000-0000-4000-8000-000000000001");

describe("browser H.264 video & backpressure protocol contracts", () => {
  it("requires codec/key/generation/seq/pts on h264 headers and forbids them on jpeg", () => {
    const validH264 = {
      encoding: "h264" as const,
      codec: "avc1.640033",
      key: true,
      generation: 1,
      seq: 1,
      pts: 16_666,
      frameId: 1,
      surfaceId,
      viewportWidth: 1280,
      viewportHeight: 800,
      rasterWidth: 2560,
      rasterHeight: 1600,
    };
    expect(BrowserBinaryFrameHeaderSchema.safeParse(validH264).success).toBe(true);

    // Missing any H.264 metadata field must fail.
    for (const omitted of ["codec", "key", "generation", "seq", "pts"] as const) {
      const partial = { ...validH264 };
      delete partial[omitted];
      expect(BrowserBinaryFrameHeaderSchema.safeParse(partial).success).toBe(false);
    }

    // JPEG with any H.264 field must fail.
    const validJpeg = {
      encoding: "jpeg" as const,
      frameId: 1,
      surfaceId,
      viewportWidth: 1280,
      viewportHeight: 800,
      rasterWidth: 1280,
      rasterHeight: 800,
    };
    expect(BrowserBinaryFrameHeaderSchema.safeParse(validJpeg).success).toBe(true);
    expect(
      BrowserBinaryFrameHeaderSchema.safeParse({ ...validJpeg, codec: "avc1.640033" }).success,
    ).toBe(false);
    expect(BrowserBinaryFrameHeaderSchema.safeParse({ ...validJpeg, key: true }).success).toBe(
      false,
    );
  });

  it("verifies Annex-B start codes in decodeBrowserFrameEnvelope for h264 payloads", () => {
    const header = BrowserBinaryFrameHeaderSchema.parse({
      encoding: "h264",
      codec: "avc1.640033",
      key: true,
      generation: 1,
      seq: 1,
      pts: 0,
      frameId: 1,
      surfaceId,
      viewportWidth: 800,
      viewportHeight: 600,
      rasterWidth: 800,
      rasterHeight: 600,
    });
    const annexB4 = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x33]);
    const annexB3 = new Uint8Array([0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
    const bogus = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    expect(decodeBrowserFrameEnvelope(encodeEnvelope(header, annexB4)).data).toEqual(annexB4);
    expect(decodeBrowserFrameEnvelope(encodeEnvelope(header, annexB3)).data).toEqual(annexB3);
    expect(() => decodeBrowserFrameEnvelope(encodeEnvelope(header, bogus))).toThrow();
  });

  it("projects video only on BrowserViewerSnapshotSchema and rejects it on BrowserRuntimeSnapshotSchema", () => {
    const base = {
      type: "browser.snapshot" as const,
      sessionId: "bsn_00000000-0000-4000-8000-000000000001",
      state: "ready" as const,
      access: "read-write" as const,
      dialog: null,
      targetedStreamingVersion: 1 as const,
    };
    const viewerOk = BrowserViewerSnapshotSchema.safeParse({
      ...base,
      video: ["h264"],
      surfaces: [],
    });
    expect(viewerOk.success).toBe(true);

    // Runtime snapshot is strict and explicitly omits `video`.
    expect(BrowserRuntimeSnapshotSchema.safeParse(base).success).toBe(true);
    expect(BrowserRuntimeSnapshotSchema.safeParse({ ...base, video: ["h264"] }).success).toBe(
      false,
    );
  });

  it("parses Host-only stream.consumed, stream.subscribe backpressure/video, stream.keyframe, and stream.demand video budget", () => {
    expect(
      BrowserClientMessageSchema.safeParse({
        type: "stream.subscribe",
        surfaceId,
        backpressure: 1,
        video: "h264",
      }).success,
    ).toBe(true);
    expect(
      BrowserClientMessageSchema.safeParse({
        type: "stream.consumed",
        surfaceId,
        frameId: 42,
      }).success,
    ).toBe(true);
    expect(
      BrowserClientMessageSchema.safeParse({
        type: "stream.keyframe",
        surfaceId,
      }).success,
    ).toBe(true);
    expect(
      BrowserClientMessageSchema.safeParse({
        type: "stream.demand",
        surfaceId,
        density: 2,
        maxBitrateBps: 6_000_000,
        maxFps: 30,
      }).success,
    ).toBe(true);
  });
});
