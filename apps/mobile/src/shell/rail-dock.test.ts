import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "27" },
  StyleSheet: {
    create: <T>(styles: T) => styles,
    hairlineWidth: 1 / 3,
  },
}));
vi.mock("react-native-reanimated", () => ({
  useAnimatedStyle: () => ({}),
  useSharedValue: <T>(v: T) => ({ value: v }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ height: 678, width: 466, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 20, left: 0, right: 84, top: 0 }),
}));
vi.mock("../ui/native-layout.js", () => ({
  deriveComposerBottomInset: (safeBottom: number, duo: number | null) =>
    Math.max(duo ?? safeBottom, 8),
  useDuoBottomBarInset: () => 14,
  useNativeLayoutMetrics: () => null,
}));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 20, left: 0, right: 84, top: 0 }),
}));
vi.mock("../ui/screen.js", () => ({
  useLayout: () => ({ gutter: 16, kind: "compact", readingWidth: null }),
}));

const { railDockFrame } = await import("./rail-dock.js");
const { bottomBarHeight } = await import("./bottom-bar.js");
const { tabDockLength } = await import("./tab-dock-room.js");

describe("railDockFrame", () => {
  it("stands as far from the edge as UIKit stands its own vertical bar, on either side", () => {
    // Measured on iPhone Duo's cover (iOS 27.1): an 84pt column whose 48pt bar stands 24pt in.
    const right = railDockFrame({ bottom: 14, column: 84, inset: 24, side: "right" });
    expect(right).not.toBeNull();
    expect(right).toMatchObject({ bottom: 14, end: 24 });
    expect(right!.width).toBeCloseTo(bottomBarHeight, 5);
    expect(right!.height).toBeCloseTo(tabDockLength, 5);
    expect(right!.start).toBeUndefined();
    expect(right!.end! + right!.width / 2).toBeCloseTo(24 + 48 / 2, 0);

    const ltrLeft = railDockFrame({ bottom: 14, column: 84, inset: 24, rtl: false, side: "left" });
    expect(ltrLeft).toMatchObject({ bottom: 14, start: 24 });
    expect(ltrLeft!.end).toBeUndefined();

    // In RTL, logical start is physical right and logical end is physical left.
    const rtlRight = railDockFrame({ bottom: 14, column: 84, inset: 24, rtl: true, side: "right" });
    expect(rtlRight).toMatchObject({ start: 24 });
    expect(rtlRight!.end).toBeUndefined();

    const rtlLeft = railDockFrame({ bottom: 14, column: 84, inset: 24, rtl: true, side: "left" });
    expect(rtlLeft).toMatchObject({ end: 24 });
    expect(rtlLeft!.start).toBeUndefined();
  });

  it("returns null when the side column cannot fit the capsule at UIKit's inset", () => {
    expect(railDockFrame({ bottom: 14, column: 52, inset: 24, side: "right" })).toBeNull();
    expect(railDockFrame({ bottom: 14, column: 0, inset: 24, side: "right" })).toBeNull();
    expect(railDockFrame({ bottom: 14, column: 84, inset: -1, side: "right" })).toBeNull();
  });
});
