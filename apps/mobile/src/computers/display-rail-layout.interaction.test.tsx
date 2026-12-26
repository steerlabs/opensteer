// @vitest-environment happy-dom
import type { HostClient } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeLayoutMetrics } from "../../modules/native-layout/index.js";
import { layout, overlaps } from "../../test-support/yoga-frames.js";

/*
 * A Mac app's window and a phone's screen on iPhone Duo's cover screen (466×678, the system's bar in
 * an 84pt column, 24pt from the edge), laid out by Yoga. Chat and Tabs stand on the exact frame they
 * have on Home, Tabs and pages, and the place's own bar and picture keep to the column beside them.
 */

const window = { height: 678, width: 466 };
const state = vi.hoisted(() => ({ side: "right" as "left" | "right" | "none" }));

function metrics(): NativeLayoutMetrics {
  return {
    bottomBarInset: 14,
    hasHinge: true,
    ...window,
    horizontalSizeClass: "compact",
    reservedRegions: [],
    safeArea: {
      bottom: 20,
      left: state.side === "left" ? 84 : 0,
      right: state.side === "right" ? 84 : 0,
      top: 0,
    },
    verticalBarEdge: state.side,
    verticalBarInset: 24,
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
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: () => undefined }));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: (props: { children?: ReactNode }) => props.children,
  useSafeAreaFrame: () => ({ ...window, x: 0, y: 0 }),
  // UIKit gives the pane a header's inset though its bar stands at the side (`placeTopInset`).
  useSafeAreaInsets: () => ({ ...metrics().safeArea, top: 24 }),
}));
vi.mock("../ui/native-layout.js", () => ({
  deriveComposerBottomInset: (safeBottom: number, duo: number | null) =>
    Math.max(duo ?? safeBottom, 8),
  useDuoBottomBarInset: () => 14,
  useNativeLayoutMetrics: () => metrics(),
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
vi.mock("../browser/place-agents.js", async (load) => ({
  ...(await load<typeof import("../browser/place-agents.js")>()),
  useRankedPlaceAgents: () => ({ agents: [], unnamedActing: false }),
}));
vi.mock("@opensteer/client/react", async (load) => ({
  ...(await load<typeof import("@opensteer/client/react")>()),
  usePlaceActingTasks: () => [],
}));
vi.mock("../browser/mobile-media-surface.js", () => ({ MobileMediaSurface: () => null }));
vi.mock("./phone-display-native.js", () => ({
  NativeDisplay: () => null,
  decoderFunctions: () => null,
  phoneDisplayBinary: () => false,
}));
vi.mock("./display-input.js", () => ({ DisplayControls: () => null }));
vi.mock("./app-mark.js", () => ({ MacAppIcon: () => null }));
vi.mock("../ui/foreground.js", () => ({
  useAppForeground: () => true,
  useAppNotBackground: () => true,
}));
vi.mock("../ui/last-picture-chip.js", () => ({ LastPictureChip: () => null }));
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({ useVoiceValue: () => false }));
vi.mock("../voice/use-voice-action.js", () => ({ useVoiceAction: () => null }));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: () => undefined, setOptions: () => undefined }),
}));

const { ComputerOwnerView } = await import("./phone-display.js");
const { noInsets } = await import("../layout.js");
const { PaneClearance } = await import("../ui/pane.js");
const { PlaceBarProvider } = await import("../browser/place-bar.js");
const { ToolbarButton } = await import("../browser/toolbar.js");
const { railDockFrame } = await import("../shell/rail-dock.js");
const { I18nManager, View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  I18nManager.isRTL = false;
  state.side = "right";
});

const noop = () => undefined;

function host(phone: boolean): HostClient {
  const snapshot = {
    connection: "connected",
    machines: [
      {
        computerUse: {
          ownerViews: [
            {
              expiresAt: "2099-01-01T00:00:00.000Z",
              generation: 1,
              state: "ready",
              target: phone
                ? { display: "main", kind: "phone" }
                : {
                    app: { bundleId: "net.imput.helium", displayName: "Helium", teamId: null },
                    kind: "app",
                  },
              viewId: "view",
            },
          ],
          sessions: [],
          state: "ready",
        },
        id: "machine",
        name: "Pixel",
        status: "online",
      },
    ],
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => noop,
  } as unknown as HostClient;
}

async function draw(phone: boolean, clearance = noInsets) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={window}>
        <PlaceBarProvider
          chat={{ exit: "conversation", onAsk: noop, onLeave: noop, onShowAgents: noop }}
          tabs={<ToolbarButton label="Tabs, 4" onPress={noop} symbol="square.on.square" />}
          verticalBar={state.side !== "none"}
        >
          <PaneClearance clearance={clearance}>
            <ComputerOwnerView
              // Nothing streams: only where things stand is read here.
              presence={{ interactive: false, shown: false }}
              appKey={phone ? null : "net.imput.helium"}
              generation={1}
              hostClient={host(phone)}
              machineId="machine"
              menu={[{ id: "close", label: "Close tab", onPress: noop }]}
              onReopen={noop}
              onTyping={noop}
              tabId="tab"
              viewId="view"
            />
          </PaneClearance>
        </PlaceBarProvider>
      </View>,
    ),
  );
  const frames = await layout(container, window);
  expect(frames.settled).toBe(true);
  const find = (selector: string) => container.querySelector(selector);
  const part = (id: string) => frames.frame(find(`[data-testid="${id}"]`)!);
  const named = (label: string) => frames.frame(find(`[aria-label="${label}"]`)!);
  return { find, frames, named, part };
}

const middle = (frame: { height: number; y: number }) => frame.y + frame.height / 2;

describe.each([
  ["a Mac app", false],
  ["a phone", true],
] as const)("%s on iPhone Duo's cover screen", (_place, phone) => {
  for (const rtl of [false, true])
    for (const side of ["right", "left"] as const)
      it(`stands chat and Tabs on the dock's own frame on the ${side} (${rtl ? "RTL" : "LTR"}), level with the bar`, async () => {
        I18nManager.isRTL = rtl;
        state.side = side;
        const { find, frames, named, part } = await draw(phone);
        const dock = frames.frame(find('[aria-label="Chat and tabs"]')!.parentElement!);
        const expected = railDockFrame({ bottom: 14, column: 84, inset: 24, rtl, side })!;
        expect(dock.width).toBeCloseTo(expected.width, 0);
        expect(dock.height).toBeCloseTo(expected.height, 0);
        expect(window.height - dock.y - dock.height).toBeCloseTo(expected.bottom, 0);
        expect(side === "right" ? window.width - dock.x - dock.width : dock.x).toBeCloseTo(24, 0);
        // Chat over Tabs, each a full touch target.
        const [chat, tabs] = [named("Current task"), named("Tabs, 4")];
        expect(chat.y + chat.height).toBeLessThanOrEqual(tabs.y + 0.5);
        for (const control of [chat, tabs]) {
          expect(control.width).toBeGreaterThanOrEqual(43.5);
          expect(control.height).toBeGreaterThanOrEqual(43.5);
        }

        // The place and its bar have the whole column beside the rail, and never reach under it.
        const viewer = part("display-viewer");
        expect(viewer.width).toBe(382);
        expect(viewer.x).toBe(side === "right" ? 0 : 84);
        // It starts at the screen's own top, as a page does, with no empty strip above the picture.
        expect(viewer.y).toBe(0);
        expect(overlaps(dock, viewer)).toBe(false);
        expect(part("display-toolbar").width).toBe(382);
        // Its controls stand level with Tabs; a phone's Keyboard stands with its keys, above them.
        for (const label of phone ? ["More"] : ["More", "Keyboard"])
          expect(Math.abs(middle(named(label)) - middle(tabs))).toBeLessThanOrEqual(1);
      });

  it("stands clear of what is reserved at the foot of that column, still level with the bar", async () => {
    const reserved = { height: 82, width: 84, x: 382, y: window.height - 82 };
    const { find, frames, named } = await draw(phone, { ...noInsets, bottom: reserved.height });
    const dock = frames.frame(find('[aria-label="Chat and tabs"]')!.parentElement!);
    expect(overlaps(dock, reserved)).toBe(false);
    expect(Math.abs(middle(named("More")) - middle(named("Tabs, 4")))).toBeLessThanOrEqual(1);
  });

  it("keeps them at the end of its bar where there is no such column", async () => {
    state.side = "none";
    const { find, frames, part } = await draw(phone);
    expect(find('[data-testid="place-rail"]')).toBeNull();
    const dock = frames.frame(find('[aria-label="Chat and tabs"]')!.parentElement!);
    const toolbar = part("display-toolbar");
    expect(dock.x + dock.width).toBeCloseTo(toolbar.x + toolbar.width - 12, 0);
    expect(dock.y).toBeGreaterThanOrEqual(toolbar.y);
  });
});
