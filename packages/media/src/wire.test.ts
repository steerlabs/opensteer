import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MEDIA_ACK_BYTES,
  MEDIA_FRAME_HEADER_BYTES,
  MEDIA_KEYREQ_BYTES,
  MEDIA_POSTER_HEADER_BYTES,
  MEDIA_RATE_BYTES,
  MEDIA_WIRE_VERSION,
  MediaCodec,
  MediaFrameFlags,
  MediaPosterMime,
  MediaRecordType,
  MediaWireError,
  MediaWireVersionError,
  decodeMediaRecord,
  encodeAckRecord,
  encodeControlRecord,
  encodeFrameRecord,
  encodeKeyReqRecord,
  encodePosterRecord,
  encodeRateRecord,
  isKeyFrame,
  peekMediaRecord,
  readFrameHeader,
  writeFrameHeaderInto,
} from "./wire.js";

describe("media-wire binary codec", () => {
  it("round-trips FRAME record with zero-copy payload subarray", () => {
    const payload = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x28, 0xde, 0xad, 0xbe, 0xef]);
    const record = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY | MediaFrameFlags.REFINE,
        codec: MediaCodec.H264_ANNEX_B,
        stream: 42,
        epoch: 7,
        sequence: 1001,
        keySequence: 1001,
        ptsMicros: 123_456_789_012,
        width: 2560,
        height: 1600,
      },
      payload,
    );
    expect(record.byteLength).toBe(MEDIA_FRAME_HEADER_BYTES + payload.byteLength);
    expect(peekMediaRecord(record)).toEqual({
      version: MEDIA_WIRE_VERSION,
      type: MediaRecordType.FRAME,
      stream: 42,
    });

    const header = readFrameHeader(record);
    expect(header).toEqual({
      flags: MediaFrameFlags.KEY | MediaFrameFlags.REFINE,
      codec: MediaCodec.H264_ANNEX_B,
      stream: 42,
      epoch: 7,
      sequence: 1001,
      keySequence: 1001,
      payloadLength: payload.byteLength,
      ptsMicros: 123_456_789_012,
      width: 2560,
      height: 1600,
    });
    expect(isKeyFrame(header)).toBe(true);

    const decoded = decodeMediaRecord(record);
    expect(decoded.type).toBe(MediaRecordType.FRAME);
    if (decoded.type !== MediaRecordType.FRAME) throw new Error("expected frame");
    expect(decoded.payload.buffer).toBe(record.buffer);
    expect(decoded.payload.byteOffset).toBe(MEDIA_FRAME_HEADER_BYTES);
    expect(decoded.payload).toEqual(payload);
  });

  it("supports single-allocation writeFrameHeaderInto for encoder workers", () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const backing = new Uint8Array(MEDIA_FRAME_HEADER_BYTES + payload.byteLength);
    writeFrameHeaderInto(backing, {
      flags: MediaFrameFlags.NONE,
      codec: MediaCodec.H264_ANNEX_B,
      stream: 9,
      epoch: 2,
      sequence: 50,
      keySequence: 40,
      payloadLength: payload.byteLength,
      ptsMicros: 99_000,
      width: 1280,
      height: 720,
    });
    backing.set(payload, MEDIA_FRAME_HEADER_BYTES);
    const decoded = decodeMediaRecord(backing);
    expect(decoded.type).toBe(MediaRecordType.FRAME);
    if (decoded.type !== MediaRecordType.FRAME) throw new Error("expected frame");
    expect(isKeyFrame(decoded.header)).toBe(false);
    expect(decoded.header.keySequence).toBe(40);
    expect(decoded.payload).toEqual(payload);
  });

  it("treats JPEG frames as keyframes regardless of KEY flag", () => {
    const rec = encodeFrameRecord(
      {
        flags: MediaFrameFlags.NONE,
        codec: MediaCodec.JPEG,
        stream: 3,
        epoch: 1,
        sequence: 5,
        keySequence: 5,
        ptsMicros: 100,
        width: 800,
        height: 600,
      },
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    expect(isKeyFrame(readFrameHeader(rec))).toBe(true);
  });

  it("round-trips ACK, KEYREQ, RATE, and POSTER records", () => {
    const ack = encodeAckRecord(11, 3, 55);
    expect(ack.byteLength).toBe(MEDIA_ACK_BYTES);
    expect(decodeMediaRecord(ack)).toEqual({
      type: MediaRecordType.ACK,
      stream: 11,
      epoch: 3,
      sequence: 55,
    });

    const keyreq = encodeKeyReqRecord(11, 3);
    expect(keyreq.byteLength).toBe(MEDIA_KEYREQ_BYTES);
    expect(decodeMediaRecord(keyreq)).toEqual({
      type: MediaRecordType.KEYREQ,
      stream: 11,
      epoch: 3,
    });

    const rate = encodeRateRecord({
      stream: 11,
      maxBitrateBps: 4_500_000,
      maxFps: 30,
      maxLongSide: 1920,
    });
    expect(rate.byteLength).toBe(MEDIA_RATE_BYTES);
    expect(decodeMediaRecord(rate)).toEqual({
      type: MediaRecordType.RATE,
      stream: 11,
      maxBitrateBps: 4_500_000,
      maxFps: 30,
      maxLongSide: 1920,
    });

    const thumb = new Uint8Array([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);
    const poster = encodePosterRecord(
      { mime: MediaPosterMime.JPEG, stream: 11, epoch: 3, width: 640, height: 400 },
      thumb,
    );
    expect(poster.byteLength).toBe(MEDIA_POSTER_HEADER_BYTES + thumb.byteLength);
    const decodedPoster = decodeMediaRecord(poster);
    expect(decodedPoster.type).toBe(MediaRecordType.POSTER);
    if (decodedPoster.type !== MediaRecordType.POSTER) throw new Error("expected poster");
    expect(decodedPoster.header).toEqual({
      mime: MediaPosterMime.JPEG,
      stream: 11,
      epoch: 3,
      width: 640,
      height: 400,
      payloadLength: thumb.byteLength,
    });
    expect(decodedPoster.payload).toEqual(thumb);
  });

  it("round-trips all JSON control records including sliced views with non-zero byteOffset", () => {
    const records = [
      encodeControlRecord({
        type: MediaRecordType.OPEN,
        stream: 7,
        body: {
          sessionId: "bsn_1",
          surfaceId: "tab_1",
          codec: MediaCodec.H264_ANNEX_B,
          requestId: "r1",
        },
      }),
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream: 7,
        body: {
          epoch: 2,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: 1280,
          viewportHeight: 800,
          captureWidth: 2560,
          captureHeight: 1600,
          deviceScaleFactor: 2,
          geometryRevision: 4,
          crop: { x: 0, y: 0, width: 1280, height: 800 },
        },
      }),
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: 7,
        body: { state: "live", epoch: 2 },
      }),
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "r1",
          target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
          mode: "control",
          maxLongSide: 4096,
          viewLongSide: 1920,
        },
      }),
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "r2",
          target: {
            kind: "display",
            source: { kind: "task-session", sessionId: "cus_1", appKey: "com.apple.Notes" },
          },
          mode: "watch",
          maxLongSide: 1920,
          viewLongSide: 640,
        },
      }),
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "r3",
          target: {
            kind: "display",
            source: { kind: "owner-view", viewId: "cvw_1", generation: 3 },
          },
          mode: "control",
          maxLongSide: 1920,
          viewLongSide: 1920,
        },
      }),
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: "r4",
          target: { kind: "display", source: { kind: "tab", tabId: "tab_window_1" } },
          mode: "watch",
          maxLongSide: 1280,
          viewLongSide: 320,
        },
      }),
      encodeControlRecord({
        type: MediaRecordType.STATE,
        stream: 7,
        body: { state: "protected", epoch: 4, reason: "minimized" },
      }),
      encodeControlRecord({
        type: MediaRecordType.CONFIG,
        stream: 7,
        body: {
          epoch: 5,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: 800,
          viewportHeight: 600,
          captureWidth: 800,
          captureHeight: 600,
          deviceScaleFactor: 1,
          geometryRevision: 5,
          displayWindow: true,
        },
      }),
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: 7,
        body: { requestId: "r2", reason: "window-not-current", code: 1013, tryAgain: true },
      }),
      encodeControlRecord({
        type: MediaRecordType.UNSUBSCRIBE,
        stream: 0,
        body: { requestId: "r2" },
      }),
      encodeControlRecord({
        type: MediaRecordType.UNSUBSCRIBE,
        stream: 7,
        body: { stream: 7 },
      }),
      encodeControlRecord({
        type: MediaRecordType.CLOSE,
        stream: 7,
        body: { reason: "tab-closed", code: 1000 },
      }),
    ];

    for (const raw of records) {
      // Wrap inside a padded buffer to prove byteOffset slicing works everywhere.
      const padded = new Uint8Array(raw.byteLength + 11);
      padded.set(raw, 5);
      const view = padded.subarray(5, 5 + raw.byteLength);
      const decoded = decodeMediaRecord(view);
      const reencoded = encodeControlRecord(decoded as never);
      expect(decodeMediaRecord(reencoded)).toEqual(decoded);
    }
  });

  it("throws MediaWireVersionError on version mismatch and rejects malformed frames", () => {
    const ack = encodeAckRecord(1, 0, 1);
    ack[0] = 2;
    expect(() => decodeMediaRecord(ack)).toThrow(MediaWireVersionError);

    const frame = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.H264_ANNEX_B,
        stream: 1,
        epoch: 1,
        sequence: 1,
        keySequence: 1,
        ptsMicros: 10,
        width: 100,
        height: 100,
      },
      new Uint8Array([1, 2, 3]),
    );
    // Truncated payload
    expect(() => decodeMediaRecord(frame.subarray(0, frame.byteLength - 1))).toThrow(
      MediaWireError,
    );
    // Non-zero reserved tail
    const badReserved = frame.slice();
    badReserved[39] = 1;
    expect(() => decodeMediaRecord(badReserved)).toThrow(MediaWireError);
    // Unknown flag bit
    const badFlags = frame.slice();
    badFlags[2] = 0x80;
    expect(() => decodeMediaRecord(badFlags)).toThrow(MediaWireError);
    // keySequence > sequence
    expect(() =>
      encodeFrameRecord(
        {
          flags: 0,
          codec: MediaCodec.H264_ANNEX_B,
          stream: 1,
          epoch: 1,
          sequence: 2,
          keySequence: 5,
          ptsMicros: 10,
          width: 100,
          height: 100,
        },
        new Uint8Array([1]),
      ),
    ).toThrow(MediaWireError);
  });

  it("matches canonical cross-language binary wire fixtures", () => {
    const fixturePath = path.resolve(import.meta.dirname, "../fixtures/wire-vectors.json");
    const vectors = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      frameHex: string;
      ackHex: string;
      keyReqHex: string;
      rateHex: string;
      posterHex: string;
      configHex: string;
      subscribeHex: string;
      displaySubscribeHex: string;
      stateHex: string;
      protectedStateHex: string;
      openHex: string;
      jpegConfigHex: string;
      jpegFrameHex: string;
      closeHex: string;
    };

    const frame = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.H264_ANNEX_B,
        stream: 0x01020304,
        epoch: 3,
        sequence: 10,
        keySequence: 10,
        ptsMicros: 0x0000_0001_0002_0003,
        width: 1920,
        height: 1080,
      },
      new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88]),
    );
    expect(Buffer.from(frame).toString("hex")).toBe(vectors.frameHex);

    const ack = encodeAckRecord(0x01020304, 3, 10);
    expect(Buffer.from(ack).toString("hex")).toBe(vectors.ackHex);

    const keyReq = encodeKeyReqRecord(0x01020304, 3);
    expect(Buffer.from(keyReq).toString("hex")).toBe(vectors.keyReqHex);

    const rate = encodeRateRecord({
      stream: 0x01020304,
      maxBitrateBps: 4_000_000,
      maxFps: 30,
      maxLongSide: 1920,
    });
    expect(Buffer.from(rate).toString("hex")).toBe(vectors.rateHex);

    const poster = encodePosterRecord(
      { mime: MediaPosterMime.JPEG, stream: 0x01020304, epoch: 3, width: 640, height: 360 },
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    expect(Buffer.from(poster).toString("hex")).toBe(vectors.posterHex);

    const config = encodeControlRecord({
      type: MediaRecordType.CONFIG,
      stream: 0x01020304,
      body: {
        epoch: 3,
        codec: MediaCodec.H264_ANNEX_B,
        viewportWidth: 960,
        viewportHeight: 540,
        captureWidth: 1920,
        captureHeight: 1080,
        deviceScaleFactor: 2,
        geometryRevision: 1,
      },
    });
    expect(Buffer.from(config).toString("hex")).toBe(vectors.configHex);

    const subscribe = encodeControlRecord({
      type: MediaRecordType.SUBSCRIBE,
      stream: 0,
      body: {
        requestId: "r1",
        target: { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" },
        mode: "control",
        maxLongSide: 1920,
        viewLongSide: 1280,
      },
    });
    expect(Buffer.from(subscribe).toString("hex")).toBe(vectors.subscribeHex);

    const displaySubscribe = encodeControlRecord({
      type: MediaRecordType.SUBSCRIBE,
      stream: 0,
      body: {
        requestId: "r2",
        target: { kind: "display", source: { kind: "tab", tabId: "tab_1" } },
        mode: "watch",
        maxLongSide: 1920,
        viewLongSide: 640,
      },
    });
    expect(Buffer.from(displaySubscribe).toString("hex")).toBe(vectors.displaySubscribeHex);

    const protectedState = encodeControlRecord({
      type: MediaRecordType.STATE,
      stream: 0x01020304,
      body: { state: "protected", epoch: 3, reason: "minimized" },
    });
    expect(Buffer.from(protectedState).toString("hex")).toBe(vectors.protectedStateHex);

    const state = encodeControlRecord({
      type: MediaRecordType.STATE,
      stream: 0x01020304,
      body: { state: "failed", epoch: 3, reason: "no-picture" },
    });
    expect(Buffer.from(state).toString("hex")).toBe(vectors.stateHex);

    // What a phone's JPEG producer sends: OPEN, CONFIG, a key FRAME and CLOSE.
    const open = encodeControlRecord({
      type: MediaRecordType.OPEN,
      stream: 0x01020304,
      body: { codec: MediaCodec.JPEG },
    });
    expect(Buffer.from(open).toString("hex")).toBe(vectors.openHex);

    const jpegConfig = encodeControlRecord({
      type: MediaRecordType.CONFIG,
      stream: 0x01020304,
      body: {
        epoch: 0x0002_0001,
        codec: MediaCodec.JPEG,
        viewportWidth: 412,
        viewportHeight: 892,
        captureWidth: 1082,
        captureHeight: 2342,
        deviceScaleFactor: 2.625,
        geometryRevision: 4,
      },
    });
    expect(Buffer.from(jpegConfig).toString("hex")).toBe(vectors.jpegConfigHex);

    const jpegFrame = encodeFrameRecord(
      {
        flags: MediaFrameFlags.KEY,
        codec: MediaCodec.JPEG,
        stream: 0x01020304,
        epoch: 0x0002_0001,
        sequence: 7,
        keySequence: 7,
        ptsMicros: 0x0000_0001_0002_0003,
        width: 1082,
        height: 2342,
      },
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    );
    expect(Buffer.from(jpegFrame).toString("hex")).toBe(vectors.jpegFrameHex);

    const close = encodeControlRecord({
      type: MediaRecordType.CLOSE,
      stream: 0x01020304,
      body: { reason: "tab-closed" },
    });
    expect(Buffer.from(close).toString("hex")).toBe(vectors.closeHex);
  });
});

describe("media-wire SUBSCRIBE, STATE and CONFIG bodies", () => {
  const subscribe = (body: unknown) =>
    encodeControlRecord({ type: MediaRecordType.SUBSCRIBE, stream: 0, body } as never);
  const decodeSubscribe = (body: unknown) => {
    const record = decodeMediaRecord(subscribe(body));
    if (record.type !== MediaRecordType.SUBSCRIBE) throw new Error("expected SUBSCRIBE");
    return record.body;
  };
  const base = { requestId: "r1", mode: "watch", maxLongSide: 1920, viewLongSide: 640 };
  const browser = { kind: "browser", sessionId: "bsn_1", surfaceId: "tab_1" };
  const display = (source: unknown) => ({ ...base, target: { kind: "display", source } });

  it("reads each target and source exactly", () => {
    expect(decodeSubscribe({ ...base, target: browser })).toEqual({ ...base, target: browser });
    const sources = [
      { kind: "task-session", sessionId: "cus_1" },
      { kind: "task-session", sessionId: "cus_1", appKey: "a".repeat(255) },
      { kind: "owner-view", viewId: "cvw_1", generation: Number.MAX_SAFE_INTEGER },
      { kind: "tab", tabId: "t".repeat(256) },
    ];
    for (const source of sources) {
      expect(decodeSubscribe(display(source))).toEqual(display(source));
    }
    expect(decodeSubscribe({ ...base, requestId: "r".repeat(128), target: browser })).toEqual({
      ...base,
      requestId: "r".repeat(128),
      target: browser,
    });
  });

  it("refuses every malformed, unknown or out-of-bounds shape", () => {
    const invalid: unknown[] = [
      // The previous flat body.
      { ...base, sessionId: "bsn_1", surfaceId: "tab_1" },
      { ...base },
      { ...base, target: browser, sessionId: "bsn_1" },
      { ...base, target: browser, extra: 1 },
      { ...base, target: null },
      { ...base, target: [] },
      { ...base, target: "browser" },
      { ...base, target: { kind: "phone" } },
      { ...base, target: { ...browser, extra: true } },
      { ...base, target: { kind: "browser", sessionId: "bsn_1" } },
      { ...base, target: { kind: "browser", surfaceId: "tab_1" } },
      { ...base, target: { ...browser, sessionId: "" } },
      { ...base, target: { ...browser, sessionId: "s".repeat(129) } },
      { ...base, target: { ...browser, surfaceId: "t".repeat(257) } },
      { ...base, target: { ...browser, sessionId: 1 } },
      { ...base, target: { kind: "display" } },
      { ...base, target: { kind: "display", source: { kind: "tab", tabId: "t" }, extra: 1 } },
      { ...base, requestId: "", target: browser },
      { ...base, requestId: "r".repeat(129), target: browser },
      { ...base, mode: "steer", target: browser },
      { ...base, maxLongSide: 0, target: browser },
      { ...base, maxLongSide: 16_385, target: browser },
      { ...base, viewLongSide: 1.5, target: browser },
      { ...base, viewLongSide: undefined, target: browser },
      display(null),
      display({}),
      display({ kind: "browser", sessionId: "bsn_1" }),
      display({ kind: "task-session" }),
      display({ kind: "task-session", sessionId: "" }),
      display({ kind: "task-session", sessionId: "s".repeat(129) }),
      display({ kind: "task-session", sessionId: "cus_1", appKey: "" }),
      display({ kind: "task-session", sessionId: "cus_1", appKey: "a".repeat(256) }),
      display({ kind: "task-session", sessionId: "cus_1", viewId: "cvw_1" }),
      display({ kind: "owner-view", viewId: "cvw_1" }),
      display({ kind: "owner-view", viewId: "cvw_1", generation: 0 }),
      display({ kind: "owner-view", viewId: "cvw_1", generation: -1 }),
      display({ kind: "owner-view", viewId: "cvw_1", generation: 1.5 }),
      display({ kind: "owner-view", viewId: "cvw_1", generation: "1" }),
      display({ kind: "owner-view", viewId: "cvw_1", generation: Number.MAX_SAFE_INTEGER + 1 }),
      display({ kind: "owner-view", viewId: "v".repeat(129), generation: 1 }),
      display({ kind: "owner-view", viewId: "cvw_1", generation: 1, appKey: "x" }),
      display({ kind: "tab" }),
      display({ kind: "tab", tabId: "" }),
      display({ kind: "tab", tabId: "t".repeat(257) }),
      display({ kind: "tab", tabId: "tab_1", sessionId: "cus_1" }),
      display({ kind: "Tab", tabId: "tab_1" }),
    ];
    for (const body of invalid) {
      expect(() => decodeMediaRecord(subscribe(body)), JSON.stringify(body)).toThrow(
        MediaWireError,
      );
    }
  });

  it("reads protected only with its reason", () => {
    const state = (body: unknown) =>
      decodeMediaRecord(
        encodeControlRecord({ type: MediaRecordType.STATE, stream: 3, body } as never),
      );
    expect(state({ state: "protected", epoch: 2, reason: "locked-screen" })).toEqual({
      type: MediaRecordType.STATE,
      stream: 3,
      body: { state: "protected", epoch: 2, reason: "locked-screen" },
    });
    expect(() => state({ state: "protected", epoch: 2 })).toThrow(MediaWireError);
    expect(() => state({ state: "hidden", epoch: 2, reason: "x" })).toThrow(MediaWireError);
  });

  it("reads displayWindow only as true", () => {
    const config = {
      epoch: 1,
      codec: MediaCodec.H264_ANNEX_B,
      viewportWidth: 640,
      viewportHeight: 480,
      captureWidth: 640,
      captureHeight: 480,
      deviceScaleFactor: 1,
      geometryRevision: 1,
    };
    const decode = (body: unknown) =>
      decodeMediaRecord(
        encodeControlRecord({ type: MediaRecordType.CONFIG, stream: 3, body } as never),
      );
    expect(decode({ ...config, displayWindow: true })).toMatchObject({
      body: { displayWindow: true },
    });
    expect(decode(config)).not.toHaveProperty("body.displayWindow");
    for (const displayWindow of [1, false, "true", null]) {
      expect(() => decode({ ...config, displayWindow })).toThrow(MediaWireError);
    }
  });
});
