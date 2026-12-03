import { describe, expect, it } from "vitest";
import { selectH264CodecChoice } from "./electron-video-encoder.js";

describe("selectH264CodecChoice", () => {
  it("even-crops odd dimensions, rejects tiny dims, and caps above 4K Level 5.1", () => {
    expect(selectH264CodecChoice(1, 100, 30)).toBeNull();
    const odd = selectH264CodecChoice(1281, 799, 30)!;
    expect(odd.width).toBe(1280);
    expect(odd.height).toBe(798);
    expect(odd.width % 2).toBe(0);
    expect(odd.height % 2).toBe(0);

    const huge = selectH264CodecChoice(5120, 2880, 30)!;
    expect(huge.width).toBeLessThanOrEqual(3840);
    expect(huge.height).toBeLessThanOrEqual(2160);
    expect(huge.width % 2).toBe(0);
    expect(huge.height % 2).toBe(0);
    // Preserves 16:9 aspect ratio at 3840x2160.
    expect(huge.width).toBe(3840);
    expect(huge.height).toBe(2160);
  });

  it("selects H.264 level from both macroblock count and macroblocks/sec with High + Baseline fallback", () => {
    // 1080p @ 30fps: 8,160 MBs, 244,800 MB/s -> Level 4.0 (0x28).
    const hd30 = selectH264CodecChoice(1920, 1080, 30)!;
    expect(hd30.candidates).toEqual(["avc1.640028", "avc1.42e028"]);

    // 1080p @ 60fps: 8,160 MBs, 489,600 MB/s -> exceeds Level 4.0 (245,760 MB/s), bumps to Level 4.2 (0x2a).
    const hd60 = selectH264CodecChoice(1920, 1080, 60)!;
    expect(hd60.candidates).toEqual(["avc1.64002a", "avc1.42e02a"]);

    // Retina 2560x1600 @ 30fps: 16,000 MBs, 480,000 MB/s -> Level 5.0 (0x32).
    const retina30 = selectH264CodecChoice(2560, 1600, 30)!;
    expect(retina30.candidates).toEqual(["avc1.640032", "avc1.42e032"]);

    // 4K 3840x2160 @ 30fps: 32,400 MBs, 972,000 MB/s -> Level 5.1 (0x33).
    const uhd30 = selectH264CodecChoice(3840, 2160, 30)!;
    expect(uhd30.candidates).toEqual(["avc1.640033", "avc1.42e033"]);
  });
});
