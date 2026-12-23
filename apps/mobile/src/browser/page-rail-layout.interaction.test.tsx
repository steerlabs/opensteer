// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layout, layoutWindow, overlaps } from "../../test-support/yoga-frames.js";
import type { NativeLayoutMetrics } from "../../modules/native-layout/index.js";
import { pagePictureStyle } from "./browser-frame.js";

/*
 * iPhone Duo cover screen (466×678, verticalBarEdge right/left, 84pt rail column whose own bar
 * UIKit stands 24pt from the edge, bottomBarInset 14)
 * laid out by Yoga. Verifies that the way out and Tabs land on the exact same frame as TabDock, the
 * page's history stands above them, the bottom address capsule fills the 382pt column minus gutters,
 * and nothing overlaps.
 */

const state = vi.hoisted(() => ({
  side: "right" as "left" | "right",
}));

function coverMetrics(): NativeLayoutMetrics {
  const right = state.side === "right" ? 84 : 0;
  const left = state.side === "left" ? 84 : 0;
  return {
    bottomBarInset: 14,
    hasHinge: true,
    height: 678,
    horizontalSizeClass: "compact",
    reservedRegions: [],
    safeArea: { bottom: 20, left, right, top: 0 },
    verticalBarEdge: state.side,
    verticalBarInset: 24,
    width: 466,
  };
}

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReanimated;
  return {
    ...base,
    Easing: { ...base.Easing, cubic: (value: number) => value, out: (easing: unknown) => easing },
    useAnimatedStyle: (run: () => Record<string, unknown>) => run(),
    useReducedMotion: () => true,
  };
});
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: (props: { children?: ReactNode }) => props.children,
  usePanGesture: () => ({}),
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: () => undefined }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: (props: { children?: ReactNode }) => props.children,
  useSafeAreaFrame: () => ({ height: 678, width: 466, x: 0, y: 0 }),
  useSafeAreaInsets: () => coverMetrics().safeArea,
}));
vi.mock("../ui/native-layout.js", () => ({
  deriveComposerBottomInset: (safeBottom: number, duo: number | null) =>
    Math.max(duo ?? safeBottom, 8),
  useDuoBottomBarInset: () => 14,
  useNativeLayoutMetrics: () => coverMetrics(),
}));
vi.mock("../ui/glass.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    GlassSurface: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={props.style}>{props.children}</View>
    ),
  };
});
vi.mock("../ui/symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});
vi.mock("../thread/composer-menu.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    NativeMenu: (props: { accessibilityLabel: string; children?: ReactNode; style?: unknown }) => (
      <View accessibilityLabel={props.accessibilityLabel} style={props.style}>
        {props.children}
      </View>
    ),
  };
});
vi.mock("./place-agents.js", async (load) => ({
  ...(await load<typeof import("./place-agents.js")>()),
  useRankedPlaceAgents: () => ({ agents: [], unnamedActing: false }),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));

const { useTabSwipe } = await import("./tab-swipe.js");
const { AddressCapsule } = await import("./address-bar.js");
const { PageRail } = await import("./page-rail.js");
const { PlaceBarProvider } = await import("./place-bar.js");
const { Toolbar, ToolbarButton, ToolbarGroup, ToolbarMenu } = await import("./toolbar.js");
const { useBottomBar } = await import("../shell/bottom-bar.js");
const { railDockFrame, useRailDock } = await import("../shell/rail-dock.js");
const { useContentInsets } = await import("../ui/pane.js");
const { physicalMargin } = await import("../ui/physical-edges.js");
const { I18nManager, View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  state.side = "right";
});

const noop = () => undefined;
const place = { hostClient: {} as never, tabId: "tab-1" };
const nobody = { agents: [], unnamedActing: false };

function DuoCoverPage(): ReactNode {
  const insets = useContentInsets();
  const bottomBar = useBottomBar();
  const rail = useRailDock();
  const rtl = I18nManager.isRTL;
  const more = (
    <ToolbarMenu
      label="More"
      sections={[[{ id: "r", label: "Reload", onPress: noop }]]}
      symbol="ellipsis"
    />
  );
  const history = (
    <ToolbarGroup accessibilityLabel="Page history" axis="vertical">
      <ToolbarButton label="Back" onPress={noop} symbol="chevron.left" />
      <ToolbarButton label="Forward" onPress={noop} symbol="chevron.right" />
    </ToolbarGroup>
  );
  const swipe = useTabSwipe(undefined, undefined, 466, noop);
  return (
    <View style={{ flex: 1 }}>
      <View
        style={[
          {
            flex: 1,
            paddingBottom: bottomBar.bottom,
          },
          physicalMargin(insets.left, insets.right, rtl),
        ]}
        testID="page-column"
      >
        <View style={{ flex: 1 }} testID="page-stage" />
        <Toolbar edge="bottom" testID="page-toolbar">
          <AddressCapsule
            acting={false}
            loading={false}
            menu={more}
            onEdit={noop}
            reload={<ToolbarButton label="Reload" onPress={noop} symbol="arrow.clockwise" />}
            standing={null}
            swipe={swipe}
            place={place}
            site="apple.com"
          />
        </Toolbar>
      </View>
      {rail ? (
        <PlaceBarProvider
          chat={{ exit: "conversation", onAsk: noop, onLeave: noop, onShowAgents: noop }}
          onAnswer={null}
          tabs={<ToolbarButton label="Tabs, 4" onPress={noop} symbol="square.on.square" />}
          verticalBar={false}
        >
          <PageRail here={nobody} history={history} rail={rail} shown />
        </PlaceBarProvider>
      ) : null}
    </View>
  );
}

async function draw() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={{ height: 678, width: 466 }}>
        <DuoCoverPage />
      </View>,
    ),
  );
  const frames = await layout(container, { height: 678, width: 466 });
  expect(frames.settled).toBe(true);
  return { container, frames };
}

describe("the page inside the browser pane", () => {
  it.each([
    { width: 411, height: 784 },
    { width: 382, height: 575 },
    { width: 669, height: 815 },
    { width: 844, height: 320 },
  ])("replaces a card crop with the live frame at $width × $height", async ({ width, height }) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    for (const [aspect, inset] of [
      [0, 0], // Native may display a frame before its dimensions reach JS.
      [4 / 5, 0],
      [width / height, 0],
      [width / height, 48],
      [16 / 9, 0],
      [width / height, 0],
    ] as const) {
      await act(async () =>
        root.render(
          <View style={{ width, height, paddingBottom: inset }}>
            <View testID="picture" style={pagePictureStyle(width, aspect)} />
          </View>,
        ),
      );
      const frames = await layout(container, { width, height });
      const picture = frames.frame(container.querySelector('[data-testid="picture"]')!);
      const expected = aspect ? Math.min(width, (height - inset) * aspect) : width;
      expect(Math.abs(picture.width - expected)).toBeLessThanOrEqual(1);
      expect(Math.abs(picture.x - (width - expected) / 2)).toBeLessThanOrEqual(1);
      expect(Math.abs(picture.height - (aspect ? expected / aspect : height))).toBeLessThanOrEqual(
        1,
      );
      expect(picture.y).toBe(0);
    }
  });
});

describe("iPhone Duo cover vertical rail layout", () => {
  for (const rtl of [false, true] as const) {
    for (const side of ["right", "left"] as const) {
      it(`matches TabDock's frame on the ${side} rail (${rtl ? "RTL" : "LTR"}), gives the capsule the full 382pt column, and stacks the page's history above chat and Tabs`, async () => {
        I18nManager.isRTL = rtl;
        state.side = side;
        try {
          const { container, frames } = await draw();
          const expected = railDockFrame({ bottom: 14, column: 84, inset: 24, rtl, side })!;

          const railFrame = frames.frame(container.querySelector('[data-testid="page-rail"]')!);
          const toolbarFrame = frames.frame(
            container.querySelector('[data-testid="page-toolbar"]')!,
          );
          const stageFrame = frames.frame(container.querySelector('[data-testid="page-stage"]')!);
          const addressFrame = frames.frame(
            container.querySelector('[aria-label="Address, apple.com"]')!,
          );
          const named = (label: string) =>
            frames.frame(container.querySelector(`[aria-label="${label}"]`)!);
          const tabsFrame = named("Tabs, 4");
          // The dock's own glass is around its controls, inside its rim and inset.
          const dockFrame = frames.frame(
            container.querySelector('[aria-label="Chat and tabs"]')!.parentElement!,
          );

          // Chat and Tabs match TabDock's frame without double-mirroring in RTL.
          expect(Math.abs(dockFrame.width - expected.width)).toBeLessThanOrEqual(1);
          expect(Math.abs(dockFrame.height - expected.height)).toBeLessThanOrEqual(1);
          expect(
            Math.abs(678 - (dockFrame.y + dockFrame.height) - expected.bottom),
          ).toBeLessThanOrEqual(1);
          expect(Math.abs(dockFrame.x - railFrame.x)).toBeLessThanOrEqual(1);
          const expectedOffset = 24;
          if (side === "right") {
            expect(
              Math.abs(466 - (railFrame.x + railFrame.width) - expectedOffset),
            ).toBeLessThanOrEqual(1);
            expect(toolbarFrame.x).toBe(0);
          } else {
            expect(Math.abs(railFrame.x - expectedOffset)).toBeLessThanOrEqual(1);
            expect(toolbarFrame.x).toBe(84);
          }
          expect(toolbarFrame.width).toBe(382);

          // Rail overlaps neither the stage nor the bottom toolbar.
          expect(overlaps(railFrame, toolbarFrame)).toBe(false);
          expect(overlaps(railFrame, stageFrame)).toBe(false);

          // Each stands cleanly above the next, all full 44×44 touch targets, clear of the clock.
          const controls = ["Back", "Forward", "Current task", "Tabs, 4"].map(named);
          for (const [index, control] of controls.entries()) {
            expect(control.width).toBeGreaterThanOrEqual(43.5);
            expect(control.height).toBeGreaterThanOrEqual(43.5);
            const next = controls[index + 1];
            if (next) expect(control.y + control.height).toBeLessThanOrEqual(next.y + 0.5);
          }
          expect(railFrame.y).toBeGreaterThan(678 / 2);

          // Bottom capsule center lines up with the rail's Tabs item center!
          const capsuleCenterY = addressFrame.y + addressFrame.height / 2;
          const tabsCenterY = tabsFrame.y + tabsFrame.height / 2;
          expect(Math.abs(capsuleCenterY - tabsCenterY)).toBeLessThanOrEqual(1);
        } finally {
          I18nManager.isRTL = false;
        }
      });
    }
  }
});
