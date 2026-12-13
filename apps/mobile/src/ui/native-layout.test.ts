import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "27" },
  StyleSheet: {
    absoluteFill: { bottom: 0, left: 0, position: "absolute", right: 0, top: 0 },
    create: <T>(styles: T) => styles,
  },
  View: () => null,
}));

const { deriveComposerBottomInset } = await import("./native-layout.js");
const { barOverContentOptions } = await import("./bar-over-content.js");
const { deriveLayout } = await import("../layout.js");
const { space } = await import("../theme.js");

describe("native layout & scroll-edge contracts", () => {
  it("aligns the composer dock to UIKit's bottomBarInset on iOS 27.1+ Duo and falls back cleanly", () => {
    // When UIKit reports a native bottom bar inset (e.g. iPhone Duo), follow it directly.
    expect(deriveComposerBottomInset(34, 14)).toBe(14);
    expect(deriveComposerBottomInset(21, 0)).toBe(space[8]);
    // Without a native bar inset, preserve safe-area bottom clearance with minimum margin.
    expect(deriveComposerBottomInset(34, null)).toBe(34);
    expect(deriveComposerBottomInset(0, null)).toBe(space[8]);
  });

  it("keeps 16pt compact gutters on phones, 20pt medium gutters on unfolded Duo, and 24pt split gutters on tablets", () => {
    expect(deriveLayout(320, 844)).toMatchObject({
      gutter: space[16],
      kind: "compact",
      readingWidth: null,
    });
    expect(deriveLayout(390, 844)).toMatchObject({
      gutter: space[16],
      kind: "compact",
      readingWidth: null,
    });
    expect(deriveLayout(430, 932)).toMatchObject({
      gutter: space[16],
      kind: "compact",
      readingWidth: null,
    });
    expect(deriveLayout(669, 951)).toMatchObject({
      gutter: space[20],
      kind: "medium",
      readingWidth: 960,
    });
    expect(deriveLayout(820, 1180)).toMatchObject({
      gutter: space[24],
      kind: "split",
      readingWidth: 960,
    });
  });

  it("configures iOS 26/27 Liquid Glass bars with soft top edge blur and clean bottom/side edges", () => {
    expect(barOverContentOptions(true)).toEqual({
      headerStyle: { backgroundColor: "transparent" },
      scrollEdgeEffects: { bottom: "hidden", left: "hidden", right: "hidden", top: "soft" },
    });
  });
});
