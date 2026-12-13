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
  it("centres the upright capsule in Duo cover's right vertical bar column, matching TabDock", () => {
    const frame = railDockFrame({ bottom: 14, column: 84, side: "right" });
    expect(frame).not.toBeNull();
    expect(frame!.bottom).toBe(14);
    expect(frame!.width).toBeCloseTo(bottomBarHeight, 5);
    expect(frame!.width).toBeCloseTo(48.67, 2);
    expect(frame!.height).toBeCloseTo(tabDockLength, 5);
    expect(frame!.height).toBeCloseTo(92.67, 2);
    expect(frame!.end).toBeCloseTo((84 - bottomBarHeight) / 2, 5);
    expect(frame!.end).toBeCloseTo(17.67, 2);
    expect(frame!.start).toBeUndefined();
  });

  it("places the upright capsule on the physical left in LTR and avoids double-mirroring in RTL", () => {
    const ltrLeft = railDockFrame({ bottom: 14, column: 84, rtl: false, side: "left" });
    expect(ltrLeft).not.toBeNull();
    expect(ltrLeft!.start).toBeCloseTo(17.67, 2);
    expect(ltrLeft!.end).toBeUndefined();

    // In RTL, logical start is physical right and logical end is physical left.
    const rtlRight = railDockFrame({ bottom: 14, column: 84, rtl: true, side: "right" });
    expect(rtlRight!.start).toBeCloseTo(17.67, 2);
    expect(rtlRight!.end).toBeUndefined();

    const rtlLeft = railDockFrame({ bottom: 14, column: 84, rtl: true, side: "left" });
    expect(rtlLeft!.end).toBeCloseTo(17.67, 2);
    expect(rtlLeft!.start).toBeUndefined();
  });

  it("returns null when the side column is too narrow to hold the capsule with breathing room", () => {
    expect(railDockFrame({ bottom: 14, column: 52, side: "right" })).toBeNull();
    expect(railDockFrame({ bottom: 14, column: 0, side: "right" })).toBeNull();
  });
});
