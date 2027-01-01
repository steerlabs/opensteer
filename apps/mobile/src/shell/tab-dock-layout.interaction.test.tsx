// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MockHostClient } from "@opensteer/client/mock";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DictationController } from "@opensteer/client/dictation";
import type { NativeLayoutMetrics } from "../../modules/native-layout/index.js";
import { layoutPanes, layoutPhones, type LayoutPhone } from "../../test-support/layout-phones.js";
import { layout, layoutWindow, type Rect } from "../../test-support/yoga-frames.js";

/*
 * The tab dock and Home's composer laid out together by React Native's own layout engine, as the
 * shell draws the dock over the stack's pane. What can go wrong:
 * - the dock and the composer's bar are two rows, or one row whose heights, feet or gutters
 *   differ by a point, so they read as two things that happen to be near each other;
 * - the composer runs under the dock, or leaves it no gap;
 * - beside iPhone Duo's vertical bar the dock lies across the screen instead of standing in the
 *   bar's column, or its foot is not level with the composer's, or it stands off the line UIKit's
 *   own bar and status items keep in that column;
 * - with the keyboard up, or beside a docked sidebar, the composer keeps room for a dock that is
 *   not there;
 * - the field takes focus with no on-screen keyboard (a hardware one) and the dock stays, so the
 *   open bar is squeezed beside it; or it stays away once the field is let go;
 * - a draft keeps the bar open at rest, so the dock has no row to stand in;
 * - the list's words are read beside, between or under the bar and the dock;
 * - a place in the dock is smaller than a finger.
 */

const geometry = vi.hoisted(() => ({
  frame: { height: 0, width: 0 },
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
  keyboard: false,
  /** The draft on this phone, as the store reads it. */
  draft: null as string | null,
  /** Whether this phone can dictate. */
  dictation: false,
  voice: false,
  /** What UIKit says of its bars, where the phone has native metrics. */
  metrics: null as NativeLayoutMetrics | null,
}));

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-gesture-handler",
  async () => (await import("../../test-support/yoga-frames.js")).layoutGestures,
);
vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReanimated;
  const chain: object = new Proxy({}, { get: () => () => chain });
  return {
    ...base,
    default: { ...base.default, createAnimatedComponent: (component: unknown) => component },
    FadeIn: chain,
    FadeInDown: chain,
    FadeInUp: chain,
    FadeOut: chain,
    Easing: { ...base.Easing, cubic: (value: number) => value, out: (easing: unknown) => easing },
    LinearTransition: chain,
    // An animated style is drawn at rest, at the value its shared values hold when the frames
    // are read, as Reanimated applies it on the UI thread without a render: the room kept for
    // the dock is a frame this test reads.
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
    useAnimatedRef: () => ({ current: null }),
    useDerivedValue: (run: () => unknown) => ({ value: run() }),
    withSpring: (value: unknown) => value,
  };
});
vi.mock("react-native-worklets", () => ({ scheduleOnUI: (sync: () => void) => sync() }));
vi.mock("react-native-keyboard-controller", async () => {
  const { ScrollView } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    KeyboardChatScrollView: ScrollView,
    useKeyboardState: () => 0,
    useKeyboardContext: () => ({ reanimated: { height: { value: 0 }, progress: { value: 0 } } }),
    useKeyboardHandler: () => undefined,
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => geometry.insets,
  useSafeAreaFrame: () => ({ ...geometry.frame, x: 0, y: 0 }),
  SafeAreaProvider: (props: { children?: ReactNode }) => props.children,
}));
vi.mock("../ui/native-layout.js", async (actual) => ({
  ...(await actual<typeof import("../ui/native-layout.js")>()),
  useNativeLayoutMetrics: () => geometry.metrics,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: () => ({}) },
  useFocusEffect: () => undefined,
  useNavigation: () => ({
    addListener: () => () => undefined,
    dispatch: () => undefined,
    navigate: () => undefined,
  }),
  useIsFocused: () => true,
}));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  NotificationFeedbackType: { Warning: "warning" },
  impactAsync: async () => undefined,
  notificationAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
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
    NativeMenu: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={props.style}>{props.children}</View>
    ),
  };
});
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
vi.mock("../voice/controls.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    VoiceDock: () => null,
    VoiceMic: () => <View style={{ height: 44, width: 44 }} testID="voice-action" />,
  };
});
vi.mock("../voice/use-voice-value.js", () => ({
  useVoiceAvailable: () => geometry.voice,
  useVoiceOn: () => false,
  useVoiceValue: () => false,
}));
vi.mock("../thread/first-messages.js", () => ({ FirstMessages: () => null }));
vi.mock("../thread/settings/engine-mark.js", () => ({ EngineMark: () => null }));
vi.mock("../voice/pill-mic.js", () => ({ PillMic: () => null }));
vi.mock("../ui/composer-editor.js", () => import("../ui/composer-editor.fake.js"));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
const dictation = new DictationController({
  port: {
    availability: async () =>
      geometry.dictation
        ? {
            available: true,
            languageName: "English",
            locale: "en-US",
            microphone: "granted",
            model: "installed",
          }
        : { available: false, reason: "hardware" },
    cancel: async () => undefined,
    download: async () => undefined,
    openMicrophoneSettings: async () => undefined,
    start: async () => undefined,
    stop: async () => undefined,
    subscribe: () => () => undefined,
  },
  createId: () => "00000000-0000-4000-8000-000000000000",
});
vi.mock("../dictation/context.js", () => ({ useDictation: () => dictation }));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: { readonly children?: ReactNode }) => props.children,
}));
vi.mock("../computers/phone-display-native.js", () => ({
  macWindowVideoSupported: () => true,
  nativeMediaSurfaceView: () => null,
}));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (_error: unknown, fallback: string) => fallback,
}));
vi.mock("../platform/attachment-draft-files.js", async () => ({
  ...(await import("../../test-support/answer-file-platform.js")),
  shareChatAttachment: async () => undefined,
}));
vi.mock("../ui/notifications-context.js", () => ({
  useMobileNotifications: () => ({
    enterView: () => () => undefined,
    intro: null,
    registration: { afterSuccessfulSend: async () => {} },
    readingLatest: () => undefined,
  }),
  usePushRegistration: () => ({ status: "signed-out" }),
}));
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => geometry.keyboard }));
vi.mock("../ui/cellular.js", () => ({ useCellular: () => false }));
vi.mock("../ui/ai-sharing.js", () => ({
  authorizeAiSharing: async () => true,
  useAiSharing: () => null,
}));
vi.mock("../navigation-header.js", () => ({ useAsking: () => false }));
vi.mock("../ui/mobile-client-context.js", async (actual) => ({
  ...(await actual<typeof import("../ui/mobile-client-context.js")>()),
  useMobileClient: () => ({
    drafts: {
      getKeyVersion: () => 0,
      isRestoring: () => false,
      readDictatedText: () => null,
      readDraft: () => (geometry.draft === null ? null : { text: geometry.draft }),
      readDraftUnsaved: () => false,
      readTaskStart: () => null,
      subscribeKey: () => () => undefined,
      writeDraft: async () => undefined,
    },
  }),
  useMobileSelector: <Value,>(select: (snapshot: { readonly rows: readonly [] }) => Value) =>
    select({ rows: [] }),
  useSelectedHostClient: () => null,
}));
vi.mock("../screens/deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => null,
}));
vi.mock("../threads/task-row.js", () => ({ TaskRowView: () => null, plainTaskTextInset: 24 }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));

const { NewTaskPane } = await import("../screens/new-task.js");
const { TabDockLayer } = await import("./tab-dock.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const hosts: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.dispose();
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  geometry.keyboard = false;
  geometry.draft = null;
  geometry.dictation = false;
  geometry.voice = false;
  geometry.metrics = null;
});

const bottom = (rect: Rect): number => rect.y + rect.height;
const right = (rect: Rect): number => rect.x + rect.width;

/** Home on a phone's pane, with the dock the shell draws over that pane. */
async function tasks(
  phone: LayoutPhone,
  options: { readonly fontScale?: number; readonly placement?: "bar" | "rail" | null } = {},
) {
  geometry.insets = phone.insets;
  geometry.frame = phone.window;
  Object.assign(layoutWindow, phone.window, { fontScale: options.fontScale ?? 1 });
  const verticalBar = phone.insets.left !== phone.insets.right;
  if (verticalBar && geometry.metrics === null) {
    const side = phone.insets.right > phone.insets.left ? "right" : "left";
    geometry.metrics = {
      hasHinge: true,
      ...phone.window,
      horizontalSizeClass: "compact",
      reservedRegions: [],
      safeArea: phone.insets,
      verticalBarEdge: side,
      verticalBarInset: 24,
    };
  }
  const placement =
    options.placement === undefined ? (verticalBar ? "rail" : "bar") : options.placement;
  await act(async () => dictation.refresh());
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const host = new MockHostClient({ latencyMs: 0 });
  host.goOffline();
  hosts.push(host);
  const render = () =>
    act(async () =>
      root.render(
        <View style={{ height: phone.window.height, width: phone.window.width }}>
          <TabDockLayer
            covered={false}
            current="NewTask"
            onOpenTab={() => undefined}
            onSelect={() => undefined}
            placement={placement}
          >
            <View style={{ flex: 1, paddingTop: verticalBar ? 0 : phone.header }}>
              <NewTaskPane
                groupId={null}
                onGroup={() => undefined}
                avoidKeyboard
                autoFocus={false}
                hostClient={host}
                onStarted={() => false}
                deploymentId="dep_mock"
                root={{ scrollRef: { current: null } }}
                topInset={verticalBar ? phone.insets.top : 0}
                voice
              />
            </View>
          </TabDockLayer>
        </View>,
      ),
    );
  await render();
  return { container, frames: await layout(container, phone.window), render };
}

function byTestId(container: Element, id: string): Element {
  const found = container.querySelector(`[data-testid="${id}"]`);
  if (!found) throw new Error(`No ${id}`);
  return found;
}

const compact = layoutPhones.find((phone) => phone.insets.left === phone.insets.right)!;
const duo = layoutPhones.find((phone) => phone.insets.left !== phone.insets.right)!;
/** The largest phone, which no shared list of panes holds. */
const large: LayoutPhone = {
  name: "a 6.9-inch phone",
  window: { height: 932, width: 430 },
  header: 116,
  insets: { bottom: 34, left: 0, right: 0, top: 59 },
};
/** Every other pane without a vertical bar, from common phones to a tablet's undocked pane. */
const others = [
  ...layoutPanes.filter((phone) => phone !== compact && phone.insets.left === phone.insets.right),
  large,
];
/** The phones the resting row is drawn on: 4.7, 6.1 and 6.9 inches, and iPhone Duo. */
const phones = [
  layoutPanes.find((phone) => phone.window.width === 375)!,
  layoutPanes.find((phone) => phone.window.width === 393)!,
  large,
  duo,
];

const { deriveCenteredColumnMargin, deriveLayout } = await import("../layout.js");
/** The reading column margin a pane wider than `readingWidth` applies (`deriveLayout`). */
function barMargin(phone: LayoutPhone): number {
  const usableWidth = Math.max(0, phone.window.width - phone.insets.left - phone.insets.right);
  const { readingWidth } = deriveLayout(phone.window.width, phone.window.height, {
    insets: phone.insets,
  });
  return deriveCenteredColumnMargin({ maxContentWidth: readingWidth, viewportWidth: usableWidth });
}

describe("the tab dock beside Home's composer", () => {
  for (const phone of [compact, ...others])
    for (const fontScale of [1, 3.571])
      it(`shares one row with the composer's bar on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await tasks(phone, { fontScale });
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        const dock = frames.frame(byTestId(container, "tab-dock"));
        const bar = frames.frame(byTestId(container, "composer-bar"));
        // One row: the same height and the same foot, to the point; both the composer's capsule,
        // 48 points inside a hairline rim.
        expect(Math.abs(dock.height - 48)).toBeLessThanOrEqual(1);
        expect(bar.height).toBeCloseTo(dock.height, 1);
        expect(bottom(bar)).toBeCloseTo(bottom(dock), 1);
        // The composer's own gutter at the leading end, the same at the dock's trailing end, and
        // eight points between them; in a pane wider than the reading column, at its ends.
        const gutter = 8;
        const margin = barMargin(phone);
        expect(bar.x).toBeCloseTo(margin + phone.insets.left + gutter, 1);
        expect(right(dock)).toBeCloseTo(
          phone.window.width - margin - phone.insets.right - gutter,
          1,
        );
        expect(dock.x - right(bar)).toBeCloseTo(gutter, 1);
        // Its foot is where the composer's always is: clear of the home indicator.
        expect(phone.window.height - bottom(dock)).toBeCloseTo(Math.max(phone.insets.bottom, 8), 1);
        // Each place is a whole finger's target, inside the glass.
        for (const id of ["tab-dock-home", "tab-dock-tabs"]) {
          const place = frames.frame(byTestId(container, id));
          expect(place.width).toBeGreaterThanOrEqual(44);
          expect(place.height).toBeGreaterThanOrEqual(44);
          expect(place.x).toBeGreaterThanOrEqual(dock.x - 0.5);
          expect(right(place)).toBeLessThanOrEqual(right(dock) + 0.5);
        }
        // The two sit side by side, Home first.
        const first = frames.frame(byTestId(container, "tab-dock-home"));
        const second = frames.frame(byTestId(container, "tab-dock-tabs"));
        expect(second.x).toBeCloseTo(right(first), 1);
        expect(second.y).toBeCloseTo(first.y, 1);
      });

  for (const fontScale of [1, 3.571])
    it(`stands upright in the vertical bar's column beside iPhone Duo's composer at text size ${fontScale}`, async () => {
      const { container, frames } = await tasks(duo, { fontScale });
      expect(frames.settled, "the layout never comes to rest").toBe(true);
      const dock = frames.frame(byTestId(container, "tab-dock"));
      const bar = frames.frame(byTestId(container, "composer-bar"));
      const column = { start: duo.window.width - duo.insets.right, end: duo.window.width };
      // Upright: a field's width across, its two places one over the other.
      expect(Math.abs(dock.width - 48)).toBeLessThanOrEqual(1);
      expect(Math.abs(dock.height - 92)).toBeLessThanOrEqual(1);
      const first = frames.frame(byTestId(container, "tab-dock-home"));
      const second = frames.frame(byTestId(container, "tab-dock-tabs"));
      expect(second.y).toBeCloseTo(bottom(first), 1);
      expect(second.x).toBeCloseTo(first.x, 1);
      // Aligned with UIKit's own vertical bar (24pt from screen edge), foot level with composer.
      expect(dock.x).toBeGreaterThanOrEqual(column.start);
      expect(right(dock)).toBeLessThanOrEqual(column.end);
      expect(Math.abs(column.end - right(dock) - 24)).toBeLessThanOrEqual(0.5);
      expect(bottom(dock)).toBeCloseTo(bottom(bar), 1);
      // The composer keeps no room for it: it runs to its own gutter before the column.
      expect(right(bar)).toBeCloseTo(column.start - 8, 1);
    });

  for (const side of ["right", "left"] as const)
    it(`stands on the line of UIKit's own vertical bar on the ${side}, not the column's centre`, async () => {
      const column = duo.insets.right;
      const phone: LayoutPhone = {
        ...duo,
        insets: { ...duo.insets, left: 0, right: 0, [side]: column },
      };
      geometry.metrics = {
        hasHinge: true,
        ...phone.window,
        horizontalSizeClass: "compact",
        reservedRegions: [],
        safeArea: phone.insets,
        verticalBarEdge: side,
        verticalBarInset: 24,
      };
      const { container, frames } = await tasks(phone);
      const dock = frames.frame(byTestId(container, "tab-dock"));
      const gap = side === "right" ? phone.window.width - right(dock) : dock.x;
      // Laid out on whole pixels.
      expect(Math.abs(gap - 24)).toBeLessThanOrEqual(0.5);
      // UIKit's 48pt bar is centred 48pt in from the edge; the column's centre is at 42.
      expect(Math.abs(gap + dock.width / 2 - 48)).toBeLessThanOrEqual(0.5);
    });

  it("gives the composer the whole row while the keyboard is up", async () => {
    geometry.keyboard = true;
    const { container, frames } = await tasks(compact);
    const bar = frames.frame(byTestId(container, "composer-bar"));
    expect(right(bar)).toBeCloseTo(compact.window.width - 8, 1);
  });

  it("leaves no dock and no room for one beside a docked sidebar", async () => {
    const { container, frames } = await tasks(compact, { placement: null });
    expect(container.querySelector('[data-testid="tab-dock"]')).toBeNull();
    const bar = frames.frame(byTestId(container, "composer-bar"));
    expect(right(bar)).toBeCloseTo(compact.window.width - 8, 1);
  });
});

/** The composer's field, as a tap or a hardware keyboard reaches it. */
function field(container: Element): HTMLTextAreaElement {
  const editor = container.querySelector("textarea");
  if (editor === null) throw new Error("No composer field");
  return editor;
}

/** Where the bar's trailing edge stands with the whole row its own: the screen's gutter. */
const wholeRowEdge = (phone: LayoutPhone): number => phone.window.width - phone.insets.right - 8;

describe("Home's bottom row as the field is used", () => {
  it("keeps the microphone and typing lane fixed when Voice becomes available", async () => {
    geometry.dictation = true;
    const { container, frames, render } = await tasks(large);
    const lane = field(container).parentElement!;
    const mic = container.querySelector('[aria-label="Start dictation (English)"]')!;
    expect(container.querySelector('[data-testid="voice-action"]')).toBeNull();
    geometry.voice = true;
    await render();
    const loaded = await layout(container, large.window);
    const voice = loaded.frame(byTestId(container, "voice-action"));
    expect(loaded.frame(lane)).toEqual(frames.frame(lane));
    expect(loaded.frame(mic)).toEqual(frames.frame(mic));
    expect(voice.x).toBeGreaterThanOrEqual(right(loaded.frame(mic)));
  });

  for (const phone of [compact, duo])
    for (const keyboard of [false, true])
      it(`gives the open bar the whole row the moment the field is focused, ${keyboard ? "with" : "with no"} on-screen keyboard, on ${phone.name}`, async () => {
        const { container } = await tasks(phone);
        geometry.keyboard = keyboard;
        await act(async () => field(container).focus());
        const open = await layout(container, phone.window);
        expect(open.settled, "the layout never comes to rest").toBe(true);
        const bar = open.frame(byTestId(container, "composer-bar"));
        // Its two rows, from the screen's leading gutter to its trailing one: the dock gave up
        // its room without waiting for a keyboard.
        expect(bar.height).toBeGreaterThan(48.5);
        expect(bar.x).toBeCloseTo(phone.insets.left + 8, 1);
        expect(right(bar)).toBeCloseTo(wholeRowEdge(phone), 1);
        // Let go, it is the capsule again, with the dock back beside it.
        geometry.keyboard = false;
        await act(async () => field(container).blur());
        const rest = await layout(container, phone.window);
        const capsule = rest.frame(byTestId(container, "composer-bar"));
        const dock = rest.frame(byTestId(container, "tab-dock"));
        expect(Math.abs(capsule.height - 48)).toBeLessThanOrEqual(1);
        expect(bottom(capsule)).toBeCloseTo(bottom(dock), 1);
        if (phone === duo) expect(right(capsule)).toBeCloseTo(wholeRowEdge(phone), 1);
        else expect(dock.x - right(capsule)).toBeCloseTo(8, 1);
      });

  for (const phone of phones)
    it(`rests as the one-line capsule beside the dock with a draft on ${phone.name}`, async () => {
      geometry.draft = "Book a table for Friday at Nopa for four people\nand ask about the patio";
      geometry.dictation = true;
      const { container, frames } = await tasks(phone);
      expect(frames.settled, "the layout never comes to rest").toBe(true);
      const bar = frames.frame(byTestId(container, "composer-bar"));
      const dock = frames.frame(byTestId(container, "tab-dock"));
      expect(Math.abs(bar.height - 48)).toBeLessThanOrEqual(1);
      expect(bottom(bar)).toBeCloseTo(bottom(dock), 1);
      if (phone === duo) {
        // Upright in the bar's column, and the capsule has the row to its own gutter.
        expect(dock.x).toBeGreaterThanOrEqual(phone.window.width - phone.insets.right);
        expect(right(bar)).toBeCloseTo(wholeRowEdge(phone), 1);
      } else expect(dock.x - right(bar)).toBeCloseTo(8, 1);
      // The draft's first line, cut at its end, in the capsule's one line.
      const line = byTestId(container, "composer-rest-line");
      const words = line.querySelector('[data-rn="Text"]')!;
      expect(words.textContent).toBe("Book a table for Friday at Nopa for four people");
      const lane = frames.frame(line);
      expect(lane.y).toBeGreaterThanOrEqual(bar.y);
      expect(bottom(lane)).toBeLessThanOrEqual(bottom(bar) + 0.5);
      expect(frames.cut(words) ? frames.ellipsis(words) : "end").toBe("end");
      // The microphone has its place in the capsule, after the words' lane (which ends in the
      // two points of glass before the controls, where nothing is drawn).
      const mic = frames.frame(
        container.querySelector('[aria-label="Start dictation (English)"]')!,
      );
      expect(mic.x).toBeGreaterThanOrEqual(right(lane) - 3);
      expect(right(mic)).toBeLessThanOrEqual(right(bar) + 0.5);
    });

  for (const phone of [compact, ...phones])
    for (const fontScale of [1, 3.571])
      it(`keeps room for seven characters of the draft at rest on ${phone.name} at text size ${fontScale}`, async () => {
        geometry.draft = "Find flights to Lisbon for next weekend";
        geometry.dictation = true;
        const { container, frames } = await tasks(phone, { fontScale });
        const lane = frames.frame(byTestId(container, "composer-rest-line"));
        // Seven characters at the field's size, which stops growing at 1.6 times.
        expect(lane.width).toBeGreaterThanOrEqual(7 * 17 * 0.56 * Math.min(fontScale, 1.6) - 0.5);
      });

  it("keeps the microphone's place in the capsule only where this phone can dictate", async () => {
    geometry.dictation = true;
    const can = await tasks(compact);
    const mic = can.container.querySelector('[aria-label="Start dictation (English)"]');
    expect(mic, "no microphone where the phone can dictate").not.toBeNull();
    const bar = can.frames.frame(byTestId(can.container, "composer-bar"));
    const place = can.frames.frame(mic!.parentElement!);
    expect(place.x).toBeGreaterThanOrEqual(bar.x);
    expect(right(place)).toBeLessThanOrEqual(right(bar) + 0.5);
    for (const root of roots.splice(0)) act(() => root.unmount());
    geometry.dictation = false;
    const cannot = await tasks(compact);
    expect(cannot.container.querySelector('[aria-label^="Start dictation"]')).toBeNull();
  });

  for (const phone of [compact, ...phones])
    it(`fades the list into the ground behind the whole bottom row on ${phone.name}`, async () => {
      const { container, frames } = await tasks(phone);
      const ground = frames.frame(byTestId(container, "composer-dock-ground"));
      const fade = frames.frame(byTestId(container, "composer-dock-fade"));
      const bar = frames.frame(byTestId(container, "composer-bar"));
      const dock = frames.frame(byTestId(container, "tab-dock"));
      // Edge to edge, the vertical bar's column included, from above the row to the screen's foot:
      // nothing that scrolls is read beside, between or under the bar and the dock.
      for (const layer of [ground, fade]) {
        expect(layer.x).toBeCloseTo(0, 1);
        expect(layer.width).toBeCloseTo(phone.window.width, 1);
      }
      expect(ground.y).toBeLessThan(bar.y);
      if (phone !== duo) expect(ground.y).toBeLessThan(dock.y);
      expect(bottom(ground)).toBeCloseTo(phone.window.height, 1);
      // And above that, what scrolls passes into the ground rather than stopping at an edge.
      expect(bottom(fade)).toBeCloseTo(ground.y, 1);
      expect(fade.height).toBeGreaterThanOrEqual(12);
    });
});
