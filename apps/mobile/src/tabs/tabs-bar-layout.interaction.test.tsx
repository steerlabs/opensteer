// @vitest-environment happy-dom
import { MockHostClient } from "@opensteer/client/mock";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeLayoutMetrics } from "../../modules/native-layout/index.js";
import { layoutPanes, type LayoutPhone } from "../../test-support/layout-phones.js";
import {
  layout,
  layoutWindow,
  textFaults,
  type Frames,
  type Rect,
} from "../../test-support/yoga-frames.js";

/*
 * Tabs' bottom omnibox laid out together with the TabDock by React Native's own Yoga engine
 * across every pane in `layoutPanes` × text sizes [1, 3.571].
 *
 * Verifies:
 * - Resting row height (48±1) level with the dock, `+` at leading gutter, field ending 8pt before
 *   the dock / vertical rail / column end, placeholder fitting without truncation;
 * - Focused state: dock hidden, Cancel flush at trailing gutter, field ending 8pt before Cancel,
 *   `+` holding its x position everywhere except 320pt at large text, field keeping >= 7 chars;
 * - Typing state: results list bottom 8pt above Browse with (or bar row), aligned to column
 *   gutters, top >= 8pt below the head, best row bottom-most, every row >= 44pt tall;
 * - Keyboard up vs down leaves the tab grid FlatList's frame untouched.
 */

const geometry = vi.hoisted(() => ({
  frame: { height: 0, width: 0 },
  glass: false,
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
  keyboard: false,
  keyboardHeight: 0,
  keyboardProgress: 0,
  keyboardDismisses: 0,
  metrics: null as NativeLayoutMetrics | null,
  plusLongPress: null as (() => void) | null,
  inputHandlers: null as {
    readonly onBlur?: (() => void) | undefined;
    readonly onChangeText?: ((text: string) => void) | undefined;
    readonly onFocus?: (() => void) | undefined;
  } | null,
}));

vi.mock("react-native", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    ...base,
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    Keyboard: {
      ...base.Keyboard,
      dismiss: () => {
        geometry.keyboardDismisses += 1;
      },
    },
    Pressable: (props: Record<string, unknown>) => {
      if (props["testID"] === "tabs-new-tab") {
        geometry.plusLongPress = (props["onLongPress"] as (() => void) | undefined) ?? null;
      }
      return base.Pressable(props);
    },
    TextInput: (props: Record<string, unknown>) => {
      geometry.inputHandlers = {
        onBlur: props["onBlur"] as (() => void) | undefined,
        onChangeText: props["onChangeText"] as ((text: string) => void) | undefined,
        onFocus: props["onFocus"] as (() => void) | undefined,
      };
      return base.TextInput(props);
    },
  };
});

vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReanimated;
  const chain: object = new Proxy({}, { get: () => () => chain });
  return {
    ...base,
    default: { ...base.default, createAnimatedComponent: (component: unknown) => component },
    Easing: { ...base.Easing, cubic: (value: number) => value, out: (easing: unknown) => easing },
    Extrapolation: { CLAMP: "clamp" },
    FadeIn: chain,
    FadeInDown: chain,
    FadeInUp: chain,
    FadeOut: chain,
    LinearTransition: chain,
    interpolate: (
      value: number,
      input: readonly number[],
      output: readonly number[],
      extrapolation?: string,
    ) => {
      const [in0 = 0, in1 = 1] = input;
      const [out0 = 0, out1 = 1] = output;
      const raw = in1 === in0 ? 0 : (value - in0) / (in1 - in0);
      const t = extrapolation === "clamp" ? Math.min(1, Math.max(0, raw)) : raw;
      return out0 + (out1 - out0) * t;
    },
    useAnimatedStyle: (run: () => Record<string, unknown>) =>
      new Proxy(
        {},
        {
          get: (_target, key) => run()[key as string],
          getOwnPropertyDescriptor: (_target, key) => ({
            configurable: true,
            enumerable: true,
            value: run()[key as string],
          }),
          ownKeys: () => Reflect.ownKeys(run()),
        },
      ),
    withSpring: (value: unknown) => value,
  };
});

vi.mock("react-native-keyboard-controller", () => ({
  useReanimatedKeyboardAnimation: () => ({
    height: {
      get value() {
        return geometry.keyboardHeight;
      },
    },
    progress: {
      get value() {
        return geometry.keyboardProgress;
      },
    },
  }),
}));

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: (props: { children?: ReactNode }) => props.children,
  useSafeAreaFrame: () => ({ ...geometry.frame, x: 0, y: 0 }),
  useSafeAreaInsets: () => geometry.insets,
}));
vi.mock("../ui/native-layout.js", async (actual) => ({
  ...(await actual<typeof import("../ui/native-layout.js")>()),
  useNativeLayoutMetrics: () => geometry.metrics,
}));

vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({
    dispatch: () => undefined,
    goBack: () => undefined,
    isFocused: () => true,
  }),
}));

vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  notificationAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));

vi.mock("expo-glass-effect", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    GlassView: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={props.style}>{props.children}</View>
    ),
    isGlassEffectAPIAvailable: () => false,
    isLiquidGlassAvailable: () => false,
  };
});

vi.mock("expo-image", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return { Image: (props: { style?: unknown }) => <View style={props.style} /> };
});

vi.mock("../ui/symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});

vi.mock("../ui/icon-glyph.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return { IconGlyph: () => <View style={{ height: 18, width: 18 }} /> };
});

vi.mock("../thread/composer-menu.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    NativeMenu: (props: { children?: ReactNode; style?: unknown; triggerStyle?: unknown }) => (
      <View style={[props.style, props.triggerStyle]}>{props.children}</View>
    ),
  };
});

vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: { readonly children?: ReactNode }) => props.children,
}));

vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("../computers/app-mark.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    MacAppIcon: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 32, width: props.size ?? 32 }} />
    ),
  };
});
vi.mock("../thread/shelf/place-mark.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    PlaceMark: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 20, width: props.size ?? 20 }} />
    ),
  };
});
vi.mock("../browser/acting-dot.js", () => ({ ActingDot: () => null }));
vi.mock("../browser/agent-marks.js", () => ({ AgentMarks: () => null }));
vi.mock("../screens/tab-picture.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return { TabPicture: () => <View style={{ flex: 1 }} /> };
});
vi.mock("../navigation-header.js", () => ({ useMenuAttention: () => 0 }));
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => geometry.keyboard }));
vi.mock("../ui/mobile-client-context.js", () => ({ useSelectedHostClient: () => null }));
vi.mock("../voice/use-voice-action.js", () => ({ useVoiceAction: () => ({}) }));
vi.mock("../ui/glass.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/glass.js")>()),
  useLiquidGlass: () => geometry.glass,
}));

const { TabDockLayer } = await import("../shell/tab-dock.js");
const { EmptyTabs, TabList } = await import("./tab-list.js");
const { TabHeading } = await import("./tab-heading.js");
const { SecondaryButton } = await import("../ui/primitives.js");
const { layoutReactNative } = await import("../../test-support/yoga-frames.js");
const { View } = layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
const hosts: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.dispose();
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  layoutReactNative.I18nManager.isRTL = false;
  geometry.glass = false;
  geometry.keyboard = false;
  geometry.keyboardHeight = 0;
  geometry.keyboardProgress = 0;
  geometry.keyboardDismisses = 0;
  geometry.metrics = null;
  geometry.plusLongPress = null;
  geometry.inputHandlers = null;
});

const { deriveCenteredColumnMargin, deriveLayout } = await import("../layout.js");
const { toastGap, toastMaxWidth } = await import("../ui/toast.js");
const bottom = (rect: Rect): number => rect.y + rect.height;
const right = (rect: Rect): number => rect.x + rect.width;
const inside = (inner: Rect, outer: Rect): boolean =>
  inner.x >= outer.x - 1 &&
  inner.y >= outer.y - 1 &&
  right(inner) <= right(outer) + 1 &&
  bottom(inner) <= bottom(outer) + 1;

function byTestId(container: Element, id: string): Element {
  const found = container.querySelector(`[data-testid="${id}"]`);
  if (!found) throw new Error(`No ${id}`);
  return found;
}

async function mountTabs(
  pane: LayoutPhone,
  options: { readonly fontScale?: number; readonly placement?: "bar" | "rail" | null } = {},
): Promise<{
  readonly container: HTMLElement;
  readonly frames: Frames;
  readonly host: MockHostClient;
}> {
  geometry.insets = pane.insets;
  geometry.frame = pane.window;
  Object.assign(layoutWindow, pane.window, { fontScale: options.fontScale ?? 1 });
  const verticalBar = pane.insets.left !== pane.insets.right;
  geometry.metrics = verticalBar
    ? {
        hasHinge: true,
        ...pane.window,
        horizontalSizeClass: "compact",
        reservedRegions: [],
        safeArea: pane.insets,
        verticalBarEdge: pane.insets.right > pane.insets.left ? "right" : "left",
        verticalBarInset: 24,
      }
    : null;
  const sidebar = pane.window.width >= 860;
  const placement =
    options.placement === undefined
      ? verticalBar
        ? "rail"
        : sidebar
          ? null
          : "bar"
      : options.placement;
  const host = new MockHostClient({ automations: "absent", latencyMs: 0 });
  hosts.push(host);
  await host.load();
  const deploymentId = host.getSnapshot().deploymentId!;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={{ height: pane.window.height, width: pane.window.width }}>
        <TabDockLayer
          covered={false}
          current="Tabs"
          onOpenTab={() => undefined}
          onSelect={() => undefined}
          placement={placement}
        >
          <View style={{ flex: 1, paddingTop: verticalBar ? 0 : pane.header }}>
            <TabList
              deploymentId={deploymentId}
              hostClient={host}
              onNewGuestTab={() => undefined}
              onNewTab={() => undefined}
              onOpen={() => undefined}
              onOpenAgent={() => undefined}
              shown
              tabDock
              onHeaderChange={verticalBar ? undefined : () => {}}
              topInset={verticalBar ? pane.insets.top : 0}
            />
          </View>
        </TabDockLayer>
      </View>,
    ),
  );
  return { container, frames: await layout(container, pane.window), host };
}

describe("Tabs at the largest text size", () => {
  async function mountContent(content: ReactNode, width: number) {
    geometry.frame = { width, height: 568 };
    geometry.insets = { bottom: 0, left: 0, right: 0, top: 0 };
    Object.assign(layoutWindow, geometry.frame, { fontScale: 3.571 });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(content));
    return { container, frames: await layout(container, geometry.frame) };
  }

  it.each([["Show all tabs"], ["New tab", "Reopen closed tab"]])(
    "centers %s and wraps a second action within the narrowest grid",
    async (...labels) => {
      const { container, frames } = await mountContent(
        <View style={{ width: 320, paddingHorizontal: 12 }}>
          <EmptyTabs title={labels.length === 1 ? "No tabs match" : "No tabs yet"}>
            {labels.map((label) => (
              <SecondaryButton compact key={label} label={label} onPress={() => undefined} />
            ))}
          </EmptyTabs>
        </View>,
        320,
      );
      const actions = [...container.querySelectorAll("[data-pressable]")].map(frames.frame);
      expect(actions).toHaveLength(labels.length);
      for (const action of actions) {
        expect(Math.abs(action.x + action.width / 2 - 160)).toBeLessThanOrEqual(1);
        expect(action.x).toBeGreaterThanOrEqual(12);
        expect(right(action)).toBeLessThanOrEqual(308);
        expect(action.height).toBeGreaterThanOrEqual(44);
      }
      if (actions[1]) expect(actions[1].y).toBeGreaterThan(bottom(actions[0]!));
      expect(textFaults(frames, { column: 264 })).toEqual([]);
    },
  );

  it.each(
    [320, 375, 402].flatMap((width) => [
      { width, group: false },
      { width, group: true },
    ]),
  )(
    "keeps the count clear of both glass button groups at $width pt (group $group)",
    async ({ width, group }) => {
      geometry.glass = true;
      const action = <View />;
      const onBack = group ? vi.fn() : undefined;
      const label = group ? "Launch prep" : "Agents · Alex's iPhone";
      function Stack() {
        const [header, setHeader] = useState<NativeStackNavigationOptions | null>(null);
        return (
          <View style={{ alignItems: "flex-start" }}>
            <TabHeading
              label={label}
              groupColor={group ? "#ffcc66" : undefined}
              onBack={onBack}
              count={123}
              action={action}
              onHeaderChange={setHeader}
            />
            {typeof header?.headerTitle === "function"
              ? header.headerTitle({ children: "Tabs" })
              : null}
          </View>
        );
      }
      const { container, frames } = await mountContent(<Stack />, width);
      const count = frames.texts().find(({ words }) => words === "123")!.element;
      // On iOS the title begins 145pt from the leading edge. The filter starts 69pt from the other side.
      expect(145 + right(frames.frame(count))).toBeLessThan(width - 69);
      expect(frames.cut(count)).toBe(false);
      const name = frames.texts().find(({ words }) => words === label)!.element;
      expect(frames.shown(name).length).toBeGreaterThan(0);
      if (onBack) {
        const back = container.querySelector<HTMLElement>("[data-pressable]")!;
        expect(frames.frame(back).height).toBeGreaterThanOrEqual(44);
        expect(frames.frame(back).width).toBeGreaterThanOrEqual(44);
        await act(async () => back.click());
        expect(onBack).toHaveBeenCalledOnce();
      }
    },
  );
});

describe("Tabs bottom omnibox layout across panes and text sizes", () => {
  for (const pane of layoutPanes) {
    const verticalBar = pane.insets.left !== pane.insets.right;
    const sidebar = pane.window.width >= 860;
    const gutter = 8;
    const usableWidth = Math.max(0, pane.window.width - pane.insets.left - pane.insets.right);
    const { readingWidth } = deriveLayout(pane.window.width, pane.window.height, {
      insets: pane.insets,
    });
    const margin = deriveCenteredColumnMargin({
      maxContentWidth: readingWidth,
      viewportWidth: usableWidth,
    });
    const colStart = margin + pane.insets.left + gutter;
    const colEnd = pane.window.width - margin - pane.insets.right - gutter;

    for (const fontScale of [1, 3.571]) {
      it(`lays out rest, focused and typing states cleanly on ${pane.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await mountTabs(pane, { fontScale });
        expect(frames.settled, "initial layout never settled").toBe(true);

        const plusSlot = frames.frame(byTestId(container, "tabs-plus-slot"));
        const searchSlot = frames.frame(byTestId(container, "tabs-search-slot"));
        const gridRest = frames.frame(byTestId(container, "tabs-grid"));

        // 1. Resting bar: 48±1 tall, `+` at leading gutter, field ends 8pt before dock/rail/column.
        expect(Math.abs(plusSlot.height - 48)).toBeLessThanOrEqual(1);
        expect(Math.abs(searchSlot.height - 48)).toBeLessThanOrEqual(1);
        expect(plusSlot.x).toBeCloseTo(colStart, 1);
        expect(searchSlot.x).toBeCloseTo(right(plusSlot) + gutter, 1);

        if (!verticalBar && !sidebar) {
          const dock = frames.frame(byTestId(container, "tab-dock"));
          expect(bottom(searchSlot)).toBeCloseTo(bottom(dock), 1);
          expect(dock.x - right(searchSlot)).toBeCloseTo(gutter, 1);
        } else if (verticalBar) {
          const dock = frames.frame(byTestId(container, "tab-dock"));
          expect(bottom(searchSlot)).toBeCloseTo(bottom(dock), 1);
          expect(right(searchSlot)).toBeCloseTo(colEnd, 1);
        } else {
          expect(container.querySelector('[data-testid="tab-dock"]')).toBeNull();
          expect(right(searchSlot)).toBeCloseTo(colEnd, 1);
        }

        // Placeholder fits inside the field's text room (or falls back to "Search").
        const fieldNode = byTestId(container, "tabs-omnibox-field");
        const fieldWidth = searchSlot.width;
        const textRoom = Math.max(0, fieldWidth - 49);
        const scale = Math.min(fontScale, 1.6);
        const placeholderText = fieldNode.getAttribute("data-placeholder") ?? "";
        expect(placeholderText.length).toBeGreaterThan(0);
        if (placeholderText !== "Search") {
          expect(placeholderText.length * 15 * 0.56 * scale).toBeLessThanOrEqual(textRoom + 1);
        }

        // Every grid close control stays strictly clear of physical vertical rails (Duo cover 84pt).
        const closeButtons = [...container.querySelectorAll('[aria-label^="Close "]')];
        expect(closeButtons.length).toBeGreaterThan(0);
        for (const closeButton of closeButtons) {
          const closeFrame = frames.frame(closeButton);
          expect(closeFrame.width).toBeGreaterThanOrEqual(44);
          expect(closeFrame.height).toBeGreaterThanOrEqual(44);
          expect(closeFrame.x).toBeGreaterThanOrEqual(pane.insets.left - 0.5);
          expect(right(closeFrame)).toBeLessThanOrEqual(
            pane.window.width - pane.insets.right + 0.5,
          );
        }

        // 2. Focused state: dock steps aside, Cancel flush at trailing gutter, field keeps >= 7 chars.
        await act(async () => geometry.inputHandlers?.onFocus?.());
        const focusedFrames = await layout(container, pane.window);
        const plusFocused = focusedFrames.frame(byTestId(container, "tabs-plus-slot"));
        const searchFocused = focusedFrames.frame(byTestId(container, "tabs-search-slot"));
        const cancelSlot = focusedFrames.frame(byTestId(container, "tabs-cancel-slot"));
        expect(right(cancelSlot)).toBeCloseTo(colEnd, 1);
        expect(cancelSlot.x - right(searchFocused)).toBeCloseTo(gutter, 1);

        const collapsesPlus = pane.window.width <= 320 && fontScale > 1.3;
        if (collapsesPlus) {
          expect(plusFocused.width).toBeCloseTo(0, 1);
        } else {
          expect(plusFocused.x).toBeCloseTo(plusSlot.x, 1);
          expect(plusFocused.width).toBeCloseTo(plusSlot.width, 1);
        }
        // Focused field keeps >= 7 characters even alongside the 24pt editing clear affordance.
        expect(searchFocused.width - 73).toBeGreaterThanOrEqual(7 * 15 * 0.56 * scale - 0.5);

        // 3. Typing state: results list aligns to column gutters, sits 8pt above Browse with,
        //    keeps top >= 8pt below the head, has best row at the bottom, rows >= 44pt tall.
        await act(async () => geometry.inputHandlers?.onChangeText?.("launch"));
        const typingFrames = await layout(container, pane.window);
        const resultsCard = typingFrames.frame(byTestId(container, "tabs-omnibox-results"));
        const browseWith = typingFrames.frame(byTestId(container, "tabs-browse-with"));
        expect(resultsCard.x).toBeCloseTo(colStart, 1);
        expect(right(resultsCard)).toBeCloseTo(colEnd, 1);
        expect(browseWith.y - bottom(resultsCard)).toBeCloseTo(gutter, 1);
        const headTopBound = verticalBar ? pane.insets.top : pane.header;
        expect(resultsCard.y).toBeGreaterThanOrEqual(headTopBound + gutter - 1);

        const rows = [...container.querySelectorAll('[data-testid^="omnibox-row:"]')];
        expect(rows.length).toBeGreaterThanOrEqual(2);
        for (const row of rows) {
          expect(typingFrames.frame(row).height).toBeGreaterThanOrEqual(44);
        }
        // Best row (data index 0 -> Launch plan) is bottom-most in the inverted list.
        const bestRow = rows.find((row) =>
          row.getAttribute("aria-label")?.startsWith("Launch plan"),
        )!;
        const otherRow = rows.find((row) => row !== bestRow)!;
        expect(typingFrames.frame(bestRow).y).toBeGreaterThan(typingFrames.frame(otherRow).y);

        // 4. Keyboard up leaves the tab grid FlatList's frame untouched (transform-only lift).
        geometry.keyboard = true;
        geometry.keyboardHeight = -240;
        geometry.keyboardProgress = 1;
        const keyboardFrames = await layout(container, pane.window);
        const gridKeyboard = keyboardFrames.frame(byTestId(container, "tabs-grid"));
        expect(gridKeyboard).toEqual(gridRest);
      });

      it(`floats the closed-tab toast above the bar without shifting layout on ${pane.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await mountTabs(pane, { fontScale });
        expect(frames.settled, "initial layout never settled").toBe(true);

        const gridRest = frames.frame(byTestId(container, "tabs-grid"));
        const barRest = frames.frame(byTestId(container, "tabs-bar"));
        const plusRest = frames.frame(byTestId(container, "tabs-plus-slot"));
        const searchRest = frames.frame(byTestId(container, "tabs-search-slot"));
        const dockRest =
          container.querySelector('[data-testid="tab-dock"]') === null
            ? null
            : frames.frame(byTestId(container, "tab-dock"));

        expect(container.querySelector('[data-testid="tabs-closed-toast"]')).toBeNull();

        const closeButton = container.querySelector<HTMLElement>(
          '[aria-label="Close Friday dinner"]',
        );
        expect(closeButton, "expected Close button for Friday dinner").not.toBeNull();
        await act(async () => {
          closeButton!.click();
          await Promise.resolve();
        });

        const toastFrames = await layout(container, pane.window);
        const toast = toastFrames.frame(byTestId(container, "tabs-closed-toast"));
        const undoAction = toastFrames.frame(byTestId(container, "tabs-closed-toast-action"));

        // Showing the toast never pushes the grid, bottom bar, or dock.
        expect(toastFrames.frame(byTestId(container, "tabs-grid"))).toEqual(gridRest);
        expect(toastFrames.frame(byTestId(container, "tabs-bar"))).toEqual(barRest);
        expect(toastFrames.frame(byTestId(container, "tabs-plus-slot"))).toEqual(plusRest);
        expect(toastFrames.frame(byTestId(container, "tabs-search-slot"))).toEqual(searchRest);
        if (dockRest !== null) {
          expect(toastFrames.frame(byTestId(container, "tab-dock"))).toEqual(dockRest);
        }

        // Floats toastGap (12pt) above the resting bar pills, centred in the usable column,
        // clear of iPhone Duo's vertical rail, and capped at toastMaxWidth on wide panes.
        expect(searchRest.y - bottom(toast)).toBeCloseTo(toastGap, 1);
        expect(toast.x).toBeGreaterThanOrEqual(colStart - 1);
        expect(right(toast)).toBeLessThanOrEqual(colEnd + 1);
        expect(toast.width).toBeLessThanOrEqual(toastMaxWidth + 1);
        expect(Math.abs(toast.x + toast.width / 2 - (colStart + colEnd) / 2)).toBeLessThanOrEqual(
          1,
        );
        expect(toast.height).toBeGreaterThanOrEqual(44);
        expect(undoAction.height).toBeGreaterThanOrEqual(44);
        expect(inside(undoAction, toast), "Undo action is outside the toast capsule").toBe(true);

        // Undoing dismisses the toast and still leaves the grid, bar, and dock unshifted.
        const undoButton = byTestId(container, "tabs-closed-toast-action") as HTMLElement;
        await act(async () => {
          undoButton.click();
          await Promise.resolve();
        });
        const afterUndoFrames = await layout(container, pane.window);
        expect(container.querySelector('[data-testid="tabs-closed-toast"]')).toBeNull();
        expect(afterUndoFrames.frame(byTestId(container, "tabs-grid"))).toEqual(gridRest);
        expect(afterUndoFrames.frame(byTestId(container, "tabs-bar"))).toEqual(barRest);
      });
    }
  }

  it("keeps the two new-tab actions next to the plus button on the Duo cover", async () => {
    const cover = layoutPanes.find((pane) => pane.name === "iPhone Duo beside its vertical bar")!;
    const { container } = await mountTabs(cover);
    await act(async () => geometry.plusLongPress?.());
    const frames = await layout(container, cover.window);
    const menu = frames.frame(byTestId(container, "tabs-plus-menu"));
    const plus = frames.frame(byTestId(container, "tabs-plus-slot"));
    const guest = frames.frame(container.querySelector('[aria-label="New Guest tab"]')!);
    expect(inside(guest, menu)).toBe(true);
    expect(guest.height).toBeGreaterThanOrEqual(44);
    expect(plus.y - bottom(guest)).toBeLessThanOrEqual(24);
    expect(menu.height).toBeLessThanOrEqual(2 * guest.height + 12);
  });

  it("keeps TabsBar, results, Cancel and PlusMenu clear of the physical right rail and TabDock in RTL on iPhone Duo cover", async () => {
    const duoCover = layoutPanes.find(
      (pane) => pane.name === "iPhone Duo beside its vertical bar",
    )!;
    const railLeft = duoCover.window.width - duoCover.insets.right;
    layoutReactNative.I18nManager.isRTL = true;

    const { container, frames } = await mountTabs(duoCover, { fontScale: 1 });
    expect(frames.settled).toBe(true);

    const dock = frames.frame(byTestId(container, "tab-dock"));
    const plusSlot = frames.frame(byTestId(container, "tabs-plus-slot"));
    const searchSlot = frames.frame(byTestId(container, "tabs-search-slot"));

    // TabDock sits inside the physical right rail; `+` and search stay strictly left of the rail.
    expect(dock.x).toBeGreaterThanOrEqual(railLeft - 0.5);
    expect(right(plusSlot)).toBeLessThanOrEqual(railLeft - 8 + 0.5);
    expect(right(searchSlot)).toBeLessThanOrEqual(plusSlot.x - 8 + 0.5);
    expect(searchSlot.x).toBeGreaterThanOrEqual(8 - 0.5);

    // Closing a tab floats the toast strictly clear of the physical right rail without shifting bar or grid.
    const gridRest = frames.frame(byTestId(container, "tabs-grid"));
    const closeButton = container.querySelector<HTMLElement>('[aria-label="Close Friday dinner"]');
    expect(closeButton, "expected Close button for Friday dinner").not.toBeNull();
    await act(async () => {
      closeButton!.click();
      await Promise.resolve();
    });
    const toastFrames = await layout(container, duoCover.window);
    const toast = toastFrames.frame(byTestId(container, "tabs-closed-toast"));
    expect(toastFrames.frame(byTestId(container, "tabs-grid"))).toEqual(gridRest);
    expect(right(toast)).toBeLessThanOrEqual(railLeft - 8 + 0.5);
    expect(toast.x).toBeGreaterThanOrEqual(8 - 0.5);

    // Focused + typing: results card, Browse with and Cancel also stay strictly clear of the rail.
    await act(async () => {
      geometry.inputHandlers?.onFocus?.();
      geometry.inputHandlers?.onChangeText?.("launch");
    });
    const typingFrames = await layout(container, duoCover.window);
    const resultsCard = typingFrames.frame(byTestId(container, "tabs-omnibox-results"));
    const browseWith = typingFrames.frame(byTestId(container, "tabs-browse-with"));
    const cancelSlot = typingFrames.frame(byTestId(container, "tabs-cancel-slot"));
    expect(right(resultsCard)).toBeLessThanOrEqual(railLeft - 8 + 0.5);
    expect(right(browseWith)).toBeLessThanOrEqual(railLeft - 8 + 0.5);
    expect(cancelSlot.x).toBeGreaterThanOrEqual(8 - 0.5);
    expect(right(cancelSlot)).toBeLessThanOrEqual(railLeft - 8 + 0.5);

    // Long-pressing `+` opens PlusMenu strictly clear of the physical right rail.
    await act(async () => geometry.plusLongPress?.());
    const menuFrames = await layout(container, duoCover.window);
    const plusMenu = menuFrames.frame(byTestId(container, "tabs-plus-menu"));
    expect(right(plusMenu)).toBeLessThanOrEqual(railLeft - 8 + 0.5);
    expect(plusMenu.x).toBeGreaterThanOrEqual(0);
  });

  it("dismisses the keyboard and keeps PlusMenu inside the screen at 375x667 with 3.571x Dynamic Type", async () => {
    const compactPhone: LayoutPhone = {
      name: "a 375x667 compact phone",
      window: { height: 667, width: 375 },
      header: 64,
      insets: { bottom: 0, left: 0, right: 0, top: 20 },
    };
    const { container } = await mountTabs(compactPhone, { fontScale: 3.571 });

    // Engage keyboard lift (293pt) then long-press `+`.
    geometry.keyboard = true;
    geometry.keyboardHeight = -293;
    geometry.keyboardProgress = 1;
    await act(async () => {
      geometry.inputHandlers?.onFocus?.();
    });
    await act(async () => {
      geometry.plusLongPress?.();
    });
    expect(geometry.keyboardDismisses).toBeGreaterThanOrEqual(1);

    // Even if measured mid-dismissal while keyboard lift is still 293pt, PlusMenu stays inside
    // the visible pane above the bar and below the header.
    const frames = await layout(container, compactPhone.window);
    const menu = frames.frame(byTestId(container, "tabs-plus-menu"));
    const lift = -293;
    expect(menu.y + lift).toBeGreaterThanOrEqual(0);
    expect(menu.height).toBeLessThanOrEqual(compactPhone.window.height + lift);
  });
});
