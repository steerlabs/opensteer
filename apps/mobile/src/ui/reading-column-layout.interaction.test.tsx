// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layout, layoutWindow, type Rect } from "../../test-support/yoga-frames.js";

/*
 * Reading column and floating bottom dock geometry laid out together by React Native's Yoga
 * engine across phones, iPhone Duo (folded and unfolded), iPad panes, 13" iPad full-screen,
 * and asymmetric safe-area insets.
 *
 * Verifies:
 * - On iPhone Duo's unfolded inner screen (669x951 and 704x1000), transcript content spans
 *   edge-to-edge inside 20pt gutters (629pt / 664pt) and the composer spans inside 8pt gutters
 *   (653pt / 688pt), with zero artificial 560pt side margins.
 * - On 13" iPad full-screen (1366x1024), both the transcript and composer centre cleanly inside
 *   the 960pt cap (203pt margin + their respective 24pt / 8pt gutters).
 * - Under asymmetric horizontal insets (such as iPhone Duo's 84pt vertical bar), both narrow
 *   and ultra-wide panes centre inside the usable width rather than the raw window width.
 */

const geometry = vi.hoisted(() => ({
  frame: { height: 0, width: 0 },
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
}));

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReanimated;
  const chain: object = new Proxy({}, { get: () => () => chain });
  return {
    ...base,
    default: { ...base.default, createAnimatedComponent: (component: unknown) => component },
    LinearTransition: chain,
    useAnimatedStyle: () => ({}),
    useDerivedValue: (run: () => unknown) => ({ value: run() }),
  };
});
vi.mock("react-native-keyboard-controller", async () => {
  const { ScrollView } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    KeyboardChatScrollView: ScrollView,
    useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: (props: { children?: ReactNode }) => props.children,
  useSafeAreaFrame: () => ({ ...geometry.frame, x: 0, y: 0 }),
  useSafeAreaInsets: () => geometry.insets,
}));
vi.mock("./native-layout.js", () => ({
  deriveComposerBottomInset: (safeBottom: number) => Math.max(safeBottom, 8),
  useDuoBottomBarInset: () => null,
}));

const { ComposerDockLayout } = await import("../thread/composer-dock.js");
const { useCenteredContentInsets } = await import("./screen.js");
const { ScrollView, Text, View } = (await import("../../test-support/yoga-frames.js"))
  .layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

const right = (rect: Rect): number => rect.x + rect.width;

function Harness(): ReactNode {
  const sides = useCenteredContentInsets();
  return (
    <ComposerDockLayout
      avoidKeyboard={false}
      dock={<View style={{ height: 48 }} testID="composer-pill" />}
    >
      {(clearance) => (
        <ScrollView
          contentContainerStyle={{
            paddingBottom: clearance + 16,
            paddingLeft: sides.paddingLeft,
            paddingRight: sides.paddingRight,
          }}
        >
          <View style={{ height: 40 }} testID="transcript-row">
            <Text>Formal verification proves properties about values and behavior.</Text>
          </View>
        </ScrollView>
      )}
    </ComposerDockLayout>
  );
}

interface PaneCase {
  readonly name: string;
  readonly window: { readonly height: number; readonly width: number };
  readonly insets: {
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
    readonly top: number;
  };
  readonly expectedRow: { readonly left: number; readonly right: number; readonly width: number };
  readonly expectedBar: { readonly left: number; readonly right: number; readonly width: number };
}

const cases: readonly PaneCase[] = [
  {
    name: "6.1-inch iPhone (compact)",
    window: { height: 852, width: 393 },
    insets: { bottom: 34, left: 0, right: 0, top: 59 },
    expectedRow: { left: 16, right: 377, width: 361 },
    expectedBar: { left: 8, right: 385, width: 377 },
  },
  {
    name: "iPhone Duo folded beside its vertical bar",
    window: { height: 678, width: 466 },
    insets: { bottom: 20, left: 0, right: 84, top: 0 },
    expectedRow: { left: 16, right: 366, width: 350 },
    expectedBar: { left: 8, right: 374, width: 366 },
  },
  {
    name: "iPhone Duo unfolded portrait (669x951)",
    window: { height: 951, width: 669 },
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
    expectedRow: { left: 20, right: 649, width: 629 },
    expectedBar: { left: 8, right: 661, width: 653 },
  },
  {
    name: "iPhone Duo unfolded (704x1000)",
    window: { height: 1000, width: 704 },
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
    expectedRow: { left: 20, right: 684, width: 664 },
    expectedBar: { left: 8, right: 696, width: 688 },
  },
  {
    name: "iPad pane beside docked sidebar (860x820)",
    window: { height: 820, width: 860 },
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
    expectedRow: { left: 24, right: 836, width: 812 },
    expectedBar: { left: 8, right: 852, width: 844 },
  },
  {
    name: "13-inch iPad full-screen (1366x1024)",
    window: { height: 1024, width: 1366 },
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
    // margin = (1366 - 960) / 2 = 203
    expectedRow: { left: 227, right: 1139, width: 912 },
    expectedBar: { left: 211, right: 1155, width: 944 },
  },
  {
    name: "asymmetric ultra-wide pane (1366x1024 with 84pt trailing bar)",
    window: { height: 1024, width: 1366 },
    insets: { bottom: 20, left: 0, right: 84, top: 24 },
    // usable = 1282, margin = (1282 - 960) / 2 = 161; centred around x = 641
    expectedRow: { left: 185, right: 1097, width: 912 },
    expectedBar: { left: 169, right: 1113, width: 944 },
  },
];

describe("reading column and composer dock Yoga frames", () => {
  for (const pane of cases) {
    it(`lays out transcript and composer with exact edges on ${pane.name}`, async () => {
      geometry.frame = pane.window;
      geometry.insets = pane.insets;
      Object.assign(layoutWindow, pane.window, { fontScale: 1 });
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      await act(async () =>
        root.render(
          <View style={{ height: pane.window.height, width: pane.window.width }}>
            <Harness />
          </View>,
        ),
      );
      const frames = await layout(container, pane.window);
      expect(frames.settled, "layout never settled").toBe(true);

      const row = frames.frame(container.querySelector('[data-testid="transcript-row"]')!);
      const bar = frames.frame(container.querySelector('[data-testid="composer-pill"]')!);

      expect(row.x).toBeCloseTo(pane.expectedRow.left, 1);
      expect(right(row)).toBeCloseTo(pane.expectedRow.right, 1);
      expect(row.width).toBeCloseTo(pane.expectedRow.width, 1);

      expect(bar.x).toBeCloseTo(pane.expectedBar.left, 1);
      expect(right(bar)).toBeCloseTo(pane.expectedBar.right, 1);
      expect(bar.width).toBeCloseTo(pane.expectedBar.width, 1);
    });
  }
});
