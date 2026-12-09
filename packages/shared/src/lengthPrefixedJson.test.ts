import { describe, expect, it } from "vitest";
import {
  encodeLengthPrefixedJson,
  LengthPrefixedFrameReader,
  LengthPrefixedJsonReader,
} from "./lengthPrefixedJson.js";

describe("lengthPrefixedJson", () => {
  it("round-trips multi-byte UTF-8 JSON and enforces maxBodyBytes on encode", () => {
    const payload = { ok: true, text: "héllo 🚀 日本語" };
    const encoded = encodeLengthPrefixedJson(payload, 128);
    const reader = new LengthPrefixedJsonReader(128);
    expect(reader.push(encoded)).toEqual([payload]);

    const exactBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
    expect(encoded.readUInt32BE(0)).toBe(exactBytes);
    expect(() => encodeLengthPrefixedJson(payload, exactBytes - 1)).toThrow(/exceeds/);
    expect(() => encodeLengthPrefixedJson(undefined, 64)).toThrow(TypeError);
  });

  it("reassembles frames split across 1-byte chunks and multiple frames in one chunk", () => {
    const first = encodeLengthPrefixedJson({ seq: 1, pad: "a".repeat(200) }, 1024);
    const second = encodeLengthPrefixedJson({ seq: 2, pad: "b".repeat(50) }, 1024);
    const zeroHeader = Buffer.alloc(4); // 0-byte frame
    const combined = Buffer.concat([first, zeroHeader, second]);

    const byteByByte = new LengthPrefixedFrameReader(1024);
    const out1: Buffer[] = [];
    for (let i = 0; i < combined.length; i++) {
      out1.push(...byteByByte.push(combined.subarray(i, i + 1)));
    }
    expect(out1.map((b) => b.toString("utf8"))).toEqual([
      first.subarray(4).toString("utf8"),
      "",
      second.subarray(4).toString("utf8"),
    ]);

    const singlePush = new LengthPrefixedFrameReader(1024);
    const out2 = singlePush.push(combined);
    expect(out2.map((b) => b.toString("utf8"))).toEqual(out1.map((b) => b.toString("utf8")));
  });

  it("handles chunk boundaries splitting a header and spilling into the next frame", () => {
    const a = Buffer.concat([Buffer.from([0, 0, 0, 5]), Buffer.from("hello")]);
    const b = Buffer.concat([
      Buffer.from([0, 0, 0, 0]),
      Buffer.from([0, 0, 0, 3]),
      Buffer.from("xyz"),
    ]);
    const all = Buffer.concat([a, b]);

    const reader = new LengthPrefixedFrameReader(64);
    expect(reader.push(all.subarray(0, 2))).toEqual([]);
    expect(reader.push(all.subarray(2, 6))).toEqual([]);
    const frames = reader.push(all.subarray(6));
    expect(frames.map((f) => f.toString("utf8"))).toEqual(["hello", "", "xyz"]);
  });

  it("rejects oversized announced lengths before buffering the body", () => {
    const reader = new LengthPrefixedFrameReader(64);
    const maliciousHeader = Buffer.alloc(4);
    maliciousHeader.writeUInt32BE(1_000_000, 0);
    expect(() => reader.push(maliciousHeader)).toThrow(/exceeds 64 bytes/);

    // Also across split header bytes.
    const reader2 = new LengthPrefixedFrameReader(64);
    expect(reader2.push(maliciousHeader.subarray(0, 2))).toEqual([]);
    expect(() => reader2.push(maliciousHeader.subarray(2))).toThrow(/exceeds 64 bytes/);
  });
});
