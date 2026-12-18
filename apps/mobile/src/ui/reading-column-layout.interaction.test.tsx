// @vitest-environment happy-dom
import { act, StrictMode, useRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { KeyboardHandler } from "react-native-keyboard-controller";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeFieldBlurred, nativeFieldFocused } from "./native-field-focus.js";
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
  focused: true,
  frame: { height: 0, width: 0 },
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
  keyboard: {} as KeyboardHandler,
  keyboardHeight: 0,
  beforeSync: undefined as (() => void) | undefined,
}));

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => geometry.focused }));
vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReanimated;
  const chain: object = new Proxy({}, { get: () => () => chain });
  return {
    ...base,
    default: { ...base.default, createAnimatedComponent: (component: unknown) => component },
    LinearTransition: chain,
    useAnimatedStyle: () => ({}),
    useDerivedValue: (run: () => unknown) => ({ value: run() }),
    useSharedValue: (value: unknown) => useRef({ value }).current,
  };
});
vi.mock("react-native-worklets", () => ({
  scheduleOnUI: (sync: () => void) => {
    geometry.beforeSync?.();
    sync();
  },
}));
vi.mock("react-native-keyboard-controller", async () => {
  const { ScrollView } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    KeyboardChatScrollView: ScrollView,
    useKeyboardContext: () => ({
      reanimated: useRef({
        height: {
          get value() {
            return -geometry.keyboardHeight;
          },
        },
        progress: {
          get value() {
            return geometry.keyboardHeight / 300;
          },
        },
      }).current,
    }),
    useKeyboardHandler: (handler: KeyboardHandler) => {
      geometry.keyboard = handler;
    },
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

const { ComposerDockLayout, useDockKeyboard, dockOffset } =
  await import("../thread/composer-dock.js");
const { useCenteredContentInsets } = await import("./screen.js");
const { ScrollView, Text, View } = (await import("../../test-support/yoga-frames.js"))
  .layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  geometry.focused = true;
  geometry.keyboard = {};
  geometry.keyboardHeight = 0;
  geometry.beforeSync = undefined;
});

function mountDock(focused = true) {
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  let offset!: () => number;
  function Stage() {
    const { follow, height, progress, settle } = useDockKeyboard();
    offset = () => dockOffset(follow, height.value, progress.value, settle);
    return null;
  }
  function render(focused: boolean) {
    geometry.focused = focused;
    act(() =>
      root.render(
        <StrictMode>
          <ComposerDockLayout avoidKeyboard dock={null}>
            {() => <Stage />}
          </ComposerDockLayout>
        </StrictMode>,
      ),
    );
  }
  function send(event: keyof KeyboardHandler, progress: number) {
    geometry.keyboard[event]?.({ duration: 250, height: 300 * progress, progress, target: 1 });
  }
  // With 34pt below the dock at rest and 8pt above the keyboard, a 300pt keyboard
  // moves it 274pt. A start event announces that destination without moving it.
  geometry.insets = { bottom: 34, left: 0, right: 0, top: 59 };
  render(focused);
  return { render, send, offset: () => offset() };
}

it("follows keyboard frames through a cancelled drag", () => {
  const { offset, send } = mountDock();
  send("onStart", 1);
  expect(offset()).toBe(0);
  send("onMove", 0.5);
  expect(offset()).toBe(-137);
  send("onEnd", 1);
  expect(offset()).toBe(-274);
  send("onInteractive", 0.5);
  expect(offset()).toBe(-137);
  send("onEnd", 1);
  send("onStart", 0);
  expect(offset()).toBe(-274);
  send("onMove", 0.5);
  expect(offset()).toBe(-137);
  send("onEnd", 0);
  expect(offset()).toBe(0);
});

it("ignores Search closing over the dock even while the keyboard still reports its full height", () => {
  const { offset, render, send } = mountDock();
  render(false);
  geometry.keyboardHeight = 300;
  send("onStart", 1);
  send("onEnd", 1);
  expect(offset()).toBe(0);
  render(true);
  send("onStart", 0);
  send("onMove", 0.5);
  expect(offset()).toBe(0);
});

it("mounts above an already open keyboard", () => {
  geometry.keyboardHeight = 300;
  expect(mountDock().offset()).toBe(-274);
});

it("uses the live keyboard position if Search closes while its result is mounting", () => {
  geometry.keyboardHeight = 300;
  geometry.beforeSync = () => {
    geometry.keyboardHeight = 0;
  };
  expect(mountDock().offset()).toBe(0);
});

it("mounts mid-animation without jumping to the destination", () => {
  geometry.keyboardHeight = 150;
  const { offset, send } = mountDock();
  expect(offset()).toBe(-137);
  send("onMove", 0.75);
  expect(offset()).toBe(-205.5);
  send("onEnd", 1);
  expect(offset()).toBe(-274);
});

it("settles above the keyboard when navigation gains focus after the opening started", () => {
  const { offset, render, send } = mountDock(false);
  send("onStart", 1);
  send("onMove", 0.5);
  expect(offset()).toBe(0);
  const settle = geometry.keyboard.onEnd!;
  render(true);
  // The original UI worklet can still receive the last event.
  settle({ duration: 250, height: 300, progress: 1, target: 1 });
  expect(offset()).toBe(-274);
});

it("restores a native editor even when the keyboard finishes opening before navigation focuses", () => {
  const { offset, render, send } = mountDock(false);
  const editor = { owns: () => true, release: vi.fn() };
  nativeFieldFocused(editor);
  try {
    geometry.keyboardHeight = 300;
    send("onStart", 1);
    send("onEnd", 1);
    expect(offset()).toBe(0);
    render(true);
    expect(offset()).toBe(-274);
    render(false);
    // The dock stays put behind the incoming screen until the keyboard is gone.
    expect(offset()).toBe(-274);
    send("onEnd", 0);
    expect(offset()).toBe(0);
  } finally {
    nativeFieldBlurred(editor);
  }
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
