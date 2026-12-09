import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { escapeH264Rbsp, normalizeH264ZeroReorder, unescapeH264Rbsp } from "./h264-sps.js";

const fixturesDir = path.resolve(
  import.meta.dirname,
  "../../../apps/mobile/modules/phone-display/tests/native/fixtures",
);

class TestBitReader {
  pos = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  bit(): number {
    const b = (this.bytes[this.pos >>> 3]! >>> (7 - (this.pos & 7))) & 1;
    this.pos += 1;
    return b;
  }
  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i += 1) v = v * 2 + this.bit();
    return v;
  }
  ue(): number {
    let z = 0;
    while (this.bit() === 0) z += 1;
    return z === 0 ? 0 : (1 << z) - 1 + this.bits(z);
  }
  se(): number {
    const c = this.ue();
    return c & 1 ? (c + 1) >>> 1 : -(c >>> 1);
  }
}

class TestBitWriter {
  #bytes: number[] = [];
  #cur = 0;
  #bits = 0;
  bit(b: number): void {
    this.#cur = (this.#cur << 1) | (b & 1);
    this.#bits += 1;
    if (this.#bits === 8) {
      this.#bytes.push(this.#cur);
      this.#cur = 0;
      this.#bits = 0;
    }
  }
  bits(v: number, n: number): void {
    for (let i = n - 1; i >= 0; i -= 1) this.bit((v >>> i) & 1);
  }
  ue(v: number): void {
    const c = v + 1;
    let len = 0;
    for (let t = c; t > 1; t >>>= 1) len += 1;
    for (let i = 0; i < len; i += 1) this.bit(0);
    this.bits(c, len + 1);
  }
  finish(): Uint8Array {
    this.bit(1);
    if (this.#bits > 0) this.#bytes.push(this.#cur << (8 - this.#bits));
    return Uint8Array.from(this.#bytes);
  }
}

function findSpsNal(annexB: Uint8Array): Uint8Array | null {
  const starts: Array<{ start: number; body: number }> = [];
  for (let i = 0; i + 2 < annexB.length; i += 1) {
    if (annexB[i] === 0 && annexB[i + 1] === 0) {
      if (annexB[i + 2] === 1) {
        starts.push({ start: i, body: i + 3 });
        i += 2;
      } else if (i + 3 < annexB.length && annexB[i + 2] === 0 && annexB[i + 3] === 1) {
        starts.push({ start: i, body: i + 4 });
        i += 3;
      }
    }
  }
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1]!.start : annexB.length;
    const nal = annexB.subarray(starts[i]!.body, end);
    if (nal.length > 0 && (nal[0]! & 0x1f) === 7) return nal;
  }
  return null;
}

function inspectVui(spsNal: Uint8Array): {
  readonly vuiPresent: boolean;
  readonly bitstreamRestriction: boolean;
  readonly maxNumReorderFrames: number | null;
  readonly maxDecFrameBuffering: number | null;
  readonly colourPrimaries: number | null;
  readonly timeScale: number | null;
} {
  const r = new TestBitReader(unescapeH264Rbsp(spsNal));
  r.bits(8);
  const profile = r.bits(8);
  r.bits(8);
  r.bits(8);
  r.ue();
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    const chroma = r.ue();
    if (chroma === 3) r.bit();
    r.ue();
    r.ue();
    r.bit();
    if (r.bit()) {
      const count = chroma !== 3 ? 8 : 12;
      for (let i = 0; i < count; i += 1) {
        if (r.bit()) {
          const size = i < 6 ? 16 : 64;
          let last = 8;
          let next = 8;
          for (let j = 0; j < size; j += 1) {
            if (next !== 0) next = (last + r.se() + 256) & 0xff;
            last = next === 0 ? last : next;
          }
        }
      }
    }
  }
  r.ue();
  const poc = r.ue();
  if (poc === 0) r.ue();
  else if (poc === 1) {
    r.bit();
    r.se();
    r.se();
    const n = r.ue();
    for (let i = 0; i < n; i += 1) r.se();
  }
  r.ue();
  r.bit();
  r.ue();
  r.ue();
  if (!r.bit()) r.bit();
  r.bit();
  if (r.bit()) {
    r.ue();
    r.ue();
    r.ue();
    r.ue();
  }
  const vuiPresent = r.bit() === 1;
  if (!vuiPresent) {
    return {
      vuiPresent: false,
      bitstreamRestriction: false,
      maxNumReorderFrames: null,
      maxDecFrameBuffering: null,
      colourPrimaries: null,
      timeScale: null,
    };
  }
  if (r.bit()) {
    if (r.bits(8) === 255) {
      r.bits(16);
      r.bits(16);
    }
  }
  if (r.bit()) r.bit();
  let colourPrimaries: number | null = null;
  if (r.bit()) {
    r.bits(3);
    r.bit();
    if (r.bit()) {
      colourPrimaries = r.bits(8);
      r.bits(8);
      r.bits(8);
    }
  }
  if (r.bit()) {
    r.ue();
    r.ue();
  }
  let timeScale: number | null = null;
  if (r.bit()) {
    r.bits(32);
    timeScale = r.bits(32);
    r.bit();
  }
  const nalHrd = r.bit();
  if (nalHrd) {
    const cnt = r.ue();
    r.bits(8);
    for (let i = 0; i <= cnt; i += 1) {
      r.ue();
      r.ue();
      r.bit();
    }
    r.bits(20);
  }
  const vclHrd = r.bit();
  if (vclHrd) {
    const cnt = r.ue();
    r.bits(8);
    for (let i = 0; i <= cnt; i += 1) {
      r.ue();
      r.ue();
      r.bit();
    }
    r.bits(20);
  }
  if (nalHrd || vclHrd) r.bit();
  r.bit();
  const bitstreamRestriction = r.bit() === 1;
  if (!bitstreamRestriction) {
    return {
      vuiPresent: true,
      bitstreamRestriction: false,
      maxNumReorderFrames: null,
      maxDecFrameBuffering: null,
      colourPrimaries,
      timeScale,
    };
  }
  r.bit();
  r.ue();
  r.ue();
  r.ue();
  r.ue();
  const maxNumReorderFrames = r.ue();
  const maxDecFrameBuffering = r.ue();
  return {
    vuiPresent: true,
    bitstreamRestriction: true,
    maxNumReorderFrames,
    maxDecFrameBuffering,
    colourPrimaries,
    timeScale,
  };
}

function buildSyntheticSps(options: {
  readonly profileIdc?: number;
  readonly withVui?: boolean;
  readonly withColorAndTiming?: boolean;
  readonly withHrd?: boolean;
  readonly withRestriction?: boolean;
  readonly reorderFrames?: number;
  readonly maxRefFrames?: number;
}): Uint8Array {
  const w = new TestBitWriter();
  w.bits(0x67, 8);
  const profile = options.profileIdc ?? 100;
  w.bits(profile, 8);
  w.bits(0x00, 8);
  w.bits(40, 8);
  w.ue(0);
  if (profile === 100) {
    w.ue(1); // 4:2:0
    w.ue(0);
    w.ue(0);
    w.bit(0);
    w.bit(0);
  }
  w.ue(0); // log2_max_frame_num_minus4
  w.ue(0); // poc type 0
  w.ue(2); // log2_max_poc_lsb_minus4
  w.ue(options.maxRefFrames ?? 4);
  w.bit(0);
  w.ue(79); // 1280px
  w.ue(44); // 720px
  w.bit(1); // frame_mbs_only
  w.bit(1); // direct_8x8
  w.bit(0); // cropping
  if (!options.withVui) {
    w.bit(0);
  } else {
    w.bit(1); // vui_parameters_present_flag
    w.bit(0); // aspect_ratio
    w.bit(0); // overscan
    if (options.withColorAndTiming) {
      w.bit(1); // video_signal_type
      w.bits(5, 3);
      w.bit(0);
      w.bit(1); // colour_description
      w.bits(1, 8); // BT.709 primaries
      w.bits(1, 8);
      w.bits(1, 8);
    } else {
      w.bit(0);
    }
    w.bit(0); // chroma_loc
    if (options.withColorAndTiming) {
      w.bit(1); // timing_info
      w.bits(1, 32); // triggers emulation prevention (0x00 0x00 0x00 0x01)!
      w.bits(120, 32);
      w.bit(1);
    } else {
      w.bit(0);
    }
    if (options.withHrd) {
      w.bit(1); // nal_hrd
      w.ue(0);
      w.bits(4, 4);
      w.bits(4, 4);
      w.ue(100);
      w.ue(200);
      w.bit(0);
      w.bits(23, 5);
      w.bits(23, 5);
      w.bits(23, 5);
      w.bits(0, 5);
      w.bit(0); // vcl_hrd
      w.bit(0); // low_delay_hrd
    } else {
      w.bit(0);
      w.bit(0);
    }
    w.bit(0); // pic_struct
    if (options.withRestriction) {
      w.bit(1);
      w.bit(1);
      w.ue(0);
      w.ue(0);
      w.ue(11);
      w.ue(11);
      w.ue(options.reorderFrames ?? 2);
      w.ue(options.maxRefFrames ?? 4);
    } else {
      w.bit(0);
    }
  }
  const escaped = escapeH264Rbsp(w.finish());
  const out = new Uint8Array(4 + escaped.length + 6);
  out.set([0, 0, 0, 1], 0);
  out.set(escaped, 4);
  // Trailing PPS NAL so Annex B boundary assembly is exercised too.
  out.set([0, 0, 1, 0x68, 0xee, 0x3c], 4 + escaped.length);
  return out;
}

describe("normalizeH264ZeroReorder", () => {
  it("unescapes and re-escapes consecutive emulation-prevention sequences accurately", () => {
    const rbsp = new Uint8Array([0x67, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x03, 0x02]);
    const escaped = escapeH264Rbsp(rbsp);
    // Must never contain raw 00 00 00, 00 00 01, 00 00 02, or unescaped 00 00 03.
    for (let i = 0; i + 2 < escaped.length; i += 1) {
      if (escaped[i] === 0 && escaped[i + 1] === 0) {
        expect(escaped[i + 2]).toBe(3);
      }
    }
    expect(unescapeH264Rbsp(escaped)).toEqual(rbsp);
  });

  it.each(["mac-high.h264", "mac.h264", "lime-key-128x128.h264", "resized.h264"])(
    "adds zero-reorder VUI to real fixture %s and is idempotent on second pass",
    (filename) => {
      const orig = new Uint8Array(readFileSync(path.join(fixturesDir, filename)));
      const origSps = findSpsNal(orig);
      expect(origSps).not.toBeNull();
      expect(inspectVui(origSps!).vuiPresent).toBe(false);

      const patched = normalizeH264ZeroReorder(orig);
      expect(patched).not.toBe(orig);
      const patchedSps = findSpsNal(patched);
      expect(patchedSps).not.toBeNull();
      expect(inspectVui(patchedSps!)).toMatchObject({
        vuiPresent: true,
        bitstreamRestriction: true,
        maxNumReorderFrames: 0,
      });
      expect(inspectVui(patchedSps!).maxDecFrameBuffering).toBeGreaterThanOrEqual(1);

      // Already compliant -> returned untouched without copying.
      expect(normalizeH264ZeroReorder(patched)).toBe(patched);
    },
  );

  it("preserves existing VUI colour, timing (with emulation prevention), and HRD fields", () => {
    const withVuiNoRestriction = buildSyntheticSps({
      withVui: true,
      withColorAndTiming: true,
      withHrd: true,
      withRestriction: false,
      maxRefFrames: 3,
    });
    const patched = normalizeH264ZeroReorder(withVuiNoRestriction);
    expect(patched).not.toBe(withVuiNoRestriction);
    expect(inspectVui(findSpsNal(patched)!)).toEqual({
      vuiPresent: true,
      bitstreamRestriction: true,
      maxNumReorderFrames: 0,
      maxDecFrameBuffering: 3,
      colourPrimaries: 1,
      timeScale: 120,
    });
    // Preserves trailing 3-byte PPS NAL verbatim.
    expect(patched.subarray(patched.length - 6)).toEqual(
      new Uint8Array([0, 0, 1, 0x68, 0xee, 0x3c]),
    );
  });

  it("rewrites nonzero max_num_reorder_frames to 0 and skips already-zero SPS", () => {
    const nonzero = buildSyntheticSps({
      withVui: true,
      withRestriction: true,
      reorderFrames: 4,
      maxRefFrames: 4,
    });
    const patched = normalizeH264ZeroReorder(nonzero);
    expect(patched).not.toBe(nonzero);
    expect(inspectVui(findSpsNal(patched)!)).toMatchObject({
      vuiPresent: true,
      bitstreamRestriction: true,
      maxNumReorderFrames: 0,
      maxDecFrameBuffering: 4,
    });

    const alreadyZero = buildSyntheticSps({
      withVui: true,
      withRestriction: true,
      reorderFrames: 0,
      maxRefFrames: 2,
    });
    expect(normalizeH264ZeroReorder(alreadyZero)).toBe(alreadyZero);
  });

  it("returns non-SPS delta slices and malformed payloads untouched", () => {
    const delta = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x22, 0x10, 0x55]);
    expect(normalizeH264ZeroReorder(delta)).toBe(delta);

    const truncatedSps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28]);
    expect(normalizeH264ZeroReorder(truncatedSps)).toBe(truncatedSps);
  });
});
