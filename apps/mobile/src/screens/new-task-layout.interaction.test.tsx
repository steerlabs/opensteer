// @vitest-environment happy-dom
import type { KeyboardHandler } from "react-native-keyboard-controller";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeLayoutMetrics } from "../../modules/native-layout/index.js";
import { DictationController } from "@opensteer/client/dictation";
import { createUsageNoticeDismissals, folderName } from "@opensteer/client/host";
import { createConnectionController } from "@opensteer/client/connections";
import { threadFolderMaxBytes } from "@opensteer/core";
import { MockHostClient } from "@opensteer/client/mock";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { createThreadDraftStore, newTaskDraftKey } from "../client/thread-drafts.js";
import { homeDraftId } from "../home/home-draft.js";
import {
  layoutPanes,
  layoutPhones,
  layoutTextSizes,
  type LayoutPhone,
} from "../../test-support/layout-phones.js";
import {
  coveringOf,
  layout,
  layoutWindow,
  overlaps,
  reachable,
  textElement,
  readingColumn,
  textFaults,
  type Frames,
  type Rect,
} from "../../test-support/yoga-frames.js";

/*
 * Home with nothing written yet, laid out by React Native's own layout engine on every pane it is
 * drawn in, from the smallest phone and beside iPhone Duo's vertical bar to a tablet's pane, at
 * the default and the largest text size. The walk saw the composer standing over the heading at
 * the largest size, and the question a whole header lower than it should be under Home's bar.
 *
 * Here the heading and the composer never cover each other at rest, and the stage holds: it
 * starts right under the bar, cleared once; nothing is drawn outside the pane's insets; the
 * question stands at the optical centre of the room above the dock (0.78 : 1); the bar rests as
 * the 48-point capsule and opens for a draft or the keyboard; the ways to begin sit in the dock
 * above it at rest, centred in a wide pane, and leave when the bar opens; beside the vertical bar
 * the content keeps 20 points from the screen's edge and 8 from the bar.
 */

const geometry = vi.hoisted(() => ({
  frame: { height: 0, width: 0 },
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
  keyboardProgress: 0,
  keyboardListeners: new Map<string, () => void>(),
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
  // Transitions are builders; at rest they change no frame.
  const chain: object = new Proxy({}, { get: () => () => chain });
  return {
    ...base,
    default: { ...base.default, createAnimatedComponent: (component: unknown) => component },
    FadeIn: chain,
    FadeInDown: chain,
    FadeInUp: chain,
    FadeOut: chain,
    LinearTransition: chain,
    useAnimatedRef: () => ({ current: null }),
    useAnimatedStyle: (run: () => unknown) => run(),
    useDerivedValue: (run: () => unknown) => ({ value: run() }),
  };
});
vi.mock("react-native-worklets", () => ({ scheduleOnUI: (sync: () => void) => sync() }));
vi.mock("react-native-keyboard-controller", async () => {
  const { ScrollView } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    KeyboardChatScrollView: ScrollView,
    KeyboardEvents: {
      addListener(name: string, handle: () => void) {
        geometry.keyboardListeners.set(name, handle);
        return { remove: () => geometry.keyboardListeners.delete(name) };
      },
    },
    useKeyboardState: () => 300 * geometry.keyboardProgress,
    useKeyboardContext: () => ({
      reanimated: {
        height: { value: -300 * geometry.keyboardProgress },
        progress: { value: geometry.keyboardProgress },
      },
    }),
    useKeyboardHandler: (handler: KeyboardHandler) => {
      const progress = geometry.keyboardProgress;
      const frame = { duration: 250, height: 300 * progress, progress, target: 1 };
      handler.onStart?.(frame);
      handler.onMove?.(frame);
    },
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
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Heavy: "heavy", Light: "light", Medium: "medium" },
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  impactAsync: async () => undefined,
  notificationAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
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
// Glass draws a surface of the size it is given; the native effect is not what this reads.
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
// No call is on: the voice dock draws nothing, as it does at rest.
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null, VoiceMic: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({
  useVoiceAvailable: () => false,
  useVoiceOn: () => false,
  useVoiceValue: () => false,
}));
// Nothing is sent here: the started task's view is not drawn.
vi.mock("../thread/first-messages.js", () => ({ FirstMessages: () => null }));
vi.mock("../thread/settings/engine-mark.js", () => ({
  EngineMark: () => <View style={{ height: 14, width: 14 }} />,
}));
vi.mock("../voice/pill-mic.js", () => ({ PillMic: () => null }));
vi.mock("../ui/composer-editor.js", () => import("../ui/composer-editor.fake.js"));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
const dictation = new DictationController({
  port: null,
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
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => false }));
vi.mock("../ui/cellular.js", () => ({ useCellular: () => false }));
vi.mock("../ui/ai-sharing.js", () => ({
  authorizeAiSharing: async () => true,
  useAiSharing: () => null,
}));
/** What the person has typed, when a case has typed something. */
const typed = vi.hoisted(() => ({ text: null as string | null }));
vi.mock("../ui/mobile-client-context.js", async (actual) => ({
  ...(await actual<typeof import("../ui/mobile-client-context.js")>()),
  useMobileClient: () => ({
    usageNotices,
    drafts: liveDrafts ?? {
      getKeyVersion: () => 0,
      isRestoring: () => false,
      readDictatedText: () => null,
      readDraft: () => (typed.text === null ? null : { text: typed.text }),
      readDraftUnsaved: () => false,
      readTaskStart: () => null,
      subscribeKey: () => () => undefined,
      writeDraft: async (_deployment: string, _user: string, _key: string, text: string) => {
        typed.text = text;
      },
    },
  }),
  useMobileSelector: <Value,>(select: (snapshot: unknown) => Value) =>
    select({ rows: [{ deploymentId: "dep_mock", name: "Studio Mac" }] }),
}));

// The gate is not drawn here; only what stands once the computer has answered.
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => null,
}));
vi.mock("../threads/task-row.js", () => ({ TaskRowView: () => null, plainTaskTextInset: 24 }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));

const { NewTaskPane } = await import("./new-task.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
let liveClient: MockHostClient | null = null;
const usageNotices = createUsageNoticeDismissals({ read: () => [], write: () => undefined });
let liveDrafts: ReturnType<typeof createThreadDraftStore> | null = null;
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  liveClient?.dispose();
  liveClient = null;
  liveDrafts = null;
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  geometry.keyboardProgress = 0;
  geometry.metrics = null;
  typed.text = null;
});

const heading = "What do you want to get done?";
const suggestions = [
  {
    id: "flight",
    title: "Find a flight",
    detail: "Kyoto, mid-March",
    text: "Find a flight to Kyoto in mid-March under $1,200 and hold the best two options",
  },
  { id: "notes", title: "Review notes", detail: "Pick out next steps", text: "Review my notes" },
  { id: "week", title: "Plan the week", detail: "Use my calendar", text: "Plan my week" },
];

/**
 * How Home stands on a pane. Beside the vertical bar, UIKit stands the Menu in the bar, Home's
 * bar has no row, and the pane reaches the top of the screen, clearing the status bar itself.
 * Anywhere else Home's bar keeps a row for its Menu and the stack lays the pane out below it.
 */
function posture(phone: LayoutPhone) {
  const verticalBar = phone.insets.left !== phone.insets.right;
  return verticalBar
    ? { paneTop: 0, topInset: phone.insets.top, verticalBar }
    : { paneTop: phone.header, topInset: 0, verticalBar };
}

async function home(
  phone: LayoutPhone,
  fontScale: number,
  options: {
    readonly folder?: string;
    /** The one group there is, which the task starts in. */
    readonly group?: string;
    readonly live?: boolean;
    /** Drawn as Home, the root whose composer shares its row with the tab dock. */
    readonly root?: boolean;
    readonly text?: string;
  } = {},
): Promise<{ readonly container: HTMLElement; readonly frames: Frames }> {
  geometry.insets = phone.insets;
  geometry.frame = phone.window;
  geometry.metrics =
    phone.insets.left !== phone.insets.right
      ? {
          hasHinge: true,
          ...phone.window,
          horizontalSizeClass: "compact",
          reservedRegions: [],
          safeArea: phone.insets,
          verticalBarEdge: phone.insets.right > phone.insets.left ? "right" : "left",
          verticalBarInset: 24,
        }
      : null;
  Object.assign(layoutWindow, phone.window, { fontScale });
  typed.text = options.text ?? null;
  let groupId: string | null = null;
  if (options.live) {
    liveClient = new MockHostClient({
      latencyMs: 0,
      suggestions: { setup: "done", items: suggestions },
    });
    liveDrafts = createThreadDraftStore({
      filePath: "/private/drafts.json",
      now: () => new Date("2026-11-11T10:00:00Z"),
      privateFiles: new MemoryPrivateFilesystem(),
    });
    await Promise.all([liveClient.load(), liveDrafts.load()]);
    if (options.group) groupId = await liveClient.createTaskGroup(options.group);
    if (options.text !== undefined) {
      const { deploymentId, user } = liveClient.getSnapshot();
      await liveDrafts.writeDraft(
        deploymentId!,
        user!.id,
        newTaskDraftKey(homeDraftId),
        options.text,
      );
    }
  } else {
    liveClient = new MockHostClient({
      connectionController: createConnectionController({
        driver: {
          connect: async () => {
            throw new Error("offline");
          },
        },
      }),
    });
    liveClient.goOffline();
    vi.spyOn(liveClient, "getSnapshot").mockReturnValue({
      ...liveClient.getSnapshot(),
      environments: [],
      harnesses: [],
      loadedResources: [],
    });
  }
  const { paneTop, topInset } = posture(phone);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={{ height: phone.window.height, paddingTop: paneTop, width: phone.window.width }}>
        <View style={{ flex: 1 }}>
          <NewTaskPane
            folder={options.folder}
            groupId={groupId}
            onGroup={() => undefined}
            autoFocus={false}
            avoidKeyboard
            deploymentId={options.live ? liveClient!.getSnapshot().deploymentId! : "dep_mock"}
            hostClient={liveClient}
            onStarted={() => false}
            root={options.root ? { scrollRef: { current: null } } : undefined}
            topInset={topInset}
          />
        </View>
      </View>,
    ),
  );
  return { container, frames: await layout(container, phone.window) };
}

function byTestId(container: Element, id: string): Element {
  const found = container.querySelector(`[data-testid="${id}"]`);
  if (!found) throw new Error(`No ${id}: ${container.textContent ?? ""}`);
  return found;
}

/**
 * Whether a person can read an element to its last line above the composer: scrolled as far as
 * its scroll view goes (or as it stands, when nothing scrolls it), its bottom is above the dock.
 */
function readableAboveDock(frames: Frames, element: Element, dock: Element): boolean {
  const frame = frames.frame(element);
  const dockTop = frames.frame(dock).y;
  const content = element.closest('[data-rn="ScrollContent"]');
  if (!content?.parentElement) return frame.y + frame.height <= dockTop + 0.5;
  const box = frames.frame(content);
  const view = frames.frame(content.parentElement);
  const furthest = Math.max(0, box.y + box.height - (view.y + view.height));
  return frame.y + frame.height - furthest <= dockTop + 0.5;
}

const bottom = (rect: Rect): number => rect.y + rect.height;
const right = (rect: Rect): number => rect.x + rect.width;
const centreX = (rect: Rect): number => rect.x + rect.width / 2;

/** The bar at rest keeps to one line, so at a large text size its invitation ends in an ellipsis. */
const restInvitation = (words: string): boolean => words === "Ask Opensteer to…";

describe("the Tasks screen's heading and its composer", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`never cover each other on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await home(phone, fontScale);
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        expect(
          textFaults(frames, { column: readingColumn(phone), preview: restInvitation }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const title = textElement(container, heading);
        const dock = byTestId(container, "composer-dock-stack");
        expect(frames.cut(title), "the heading is cut").toBe(false);
        expect(
          overlaps(frames.frame(title), frames.frame(dock)),
          "the composer stands over the heading",
        ).toBe(false);
        // Nothing else is drawn over the heading: the dock's own full-pane layer passes touches
        // through and draws nothing, so only what it holds is asked about, above.
        expect(
          coveringOf(container, frames, title).filter((element) => !element.contains(dock)),
          "something covers the heading",
        ).toEqual([]);
      });
});

describe("the Tasks screen's empty state", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`can be read to its end above the composer on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await home(phone, fontScale);
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        expect(
          textFaults(frames, { column: readingColumn(phone), preview: restInvitation }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const dock = byTestId(container, "composer-dock-stack");
        // The computer and its connection status stay together.
        const context = textElement(container, "Studio Mac · Offline");
        expect(frames.cut(context), "the status line is cut").toBe(false);
        expect(
          readableAboveDock(frames, context, dock),
          "the computer's name can't be brought out from behind the composer",
        ).toBe(true);
        // Every text the stage holds, its ways to begin among them at the largest sizes: scrolled
        // to its end, none stays under the composer.
        const content = context.closest('[data-rn="ScrollContent"]');
        const under = frames
          .texts()
          .filter(({ element }) => content?.contains(element) && !dock.contains(element))
          .filter(({ element }) => !readableAboveDock(frames, element, dock))
          .map(({ words }) => words);
        expect(under, "text stays under the composer when scrolled to its end").toEqual([]);
      });

  for (const phone of layoutPanes)
    it(`stands Home's question whole above the composer, with open tasks left to the sidebar, on ${phone.name}`, async () => {
      const { container, frames } = await home(phone, 1, { live: true, root: true });
      expect(frames.settled, "the layout never comes to rest").toBe(true);
      const title = textElement(container, heading);
      const dock = byTestId(container, "composer-dock-stack");
      expect(frames.cut(title), "the question is cut").toBe(false);
      expect(readableAboveDock(frames, title, dock)).toBe(true);
      // The mock Home has open tasks; Home is a new task all the same.
      expect(container.querySelector('[data-testid="task-row-mark"]')).toBeNull();
      expect(container.querySelector('[aria-label="Scheduled"]')).toBeNull();
      expect(container.querySelector('[aria-label^="Done"]')).toBeNull();
    });
});

describe("a message that couldn't start a task", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`says why whole, above the composer, on ${phone.name} at text size ${fontScale}`, async () => {
        const { container } = await home(phone, fontScale, {
          text: "Find flights to Lisbon for next weekend",
        });
        const send = container.querySelector('[aria-label="Send message"]');
        if (!send) throw new Error(`No Send: ${container.textContent ?? ""}`);
        await act(async () => (send as HTMLElement).click());
        const frames = await layout(container, phone.window);
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        expect(
          textFaults(frames, {
            column: readingColumn(phone),
            // The resting capsule says the draft by its first line, cut at its end.
            preview: (words) => words === "Find flights to Lisbon for next weekend",
          }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const dock = byTestId(container, "composer-dock-stack");
        // While the main computer is asleep, the composer says so in the one shared line.
        const line = [...container.querySelectorAll('[data-rn="Text"]')].findLast((text) =>
          /^Not started\b|^Couldn| is asleep$/u.test(text.textContent ?? ""),
        );
        if (!line) throw new Error(`No failure line: ${container.textContent ?? ""}`);
        expect(frames.shown(line), "the failure is cut").toBe(line.textContent);
        expect(
          readableAboveDock(frames, line, dock),
          "the failure can't be brought out from behind the composer",
        ).toBe(true);
      });
});

describe("Home's stage", () => {
  for (const phone of layoutPanes)
    for (const fontScale of layoutTextSizes)
      it(`stands at the optical centre within its insets on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await home(phone, fontScale, { live: true });
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        expect(
          textFaults(frames, {
            column: readingColumn(phone),
            preview: (words) => words === "Mac mini · Opensteer" || restInvitation(words),
          }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const { paneTop, topInset, verticalBar } = posture(phone);
        const stage = frames.frame(byTestId(container, "stage-above").parentElement!);
        const invitation = frames.frame(byTestId(container, "stage-invitation"));
        const dock = byTestId(container, "composer-dock-stack");
        const bar = frames.frame(byTestId(container, "composer-bar"));
        const title = frames.frame(textElement(container, heading));
        const safe = { left: phone.insets.left, right: phone.window.width - phone.insets.right };

        expect(overlaps(title, frames.frame(dock)), "the dock covers the heading").toBe(false);

        // The bar's clearance is counted once: the stage starts 12 points under the pane's top,
        // past the status bar only where Home has no row over it.
        expect(stage.y).toBeCloseTo(paneTop + topInset + 12, 1);

        // Nothing a person sees is drawn under a system inset.
        const drawn = [
          ...frames.texts().map(({ element }) => element),
          ...container.querySelectorAll('[role="button"]'),
          byTestId(container, "composer-bar"),
        ];
        for (const element of drawn) {
          const seen = frames.visible(element);
          if (seen === null) continue;
          expect(
            seen.x >= safe.left - 0.5 && right(seen) <= safe.right + 0.5,
            `"${element.textContent}" is drawn under an inset`,
          ).toBe(true);
        }

        // How the column stands: centred on medium/split panes (>= 600pt usable), a strong leading
        // edge on compact phones, and beside the vertical bar 20 from the edge, 8 from the bar.
        const centered = safe.right - safe.left >= 600 && phone.window.height >= 600;
        if (centered) {
          expect(Math.abs(centreX(title) - (safe.left + safe.right) / 2)).toBeLessThan(1);
        } else if (verticalBar) {
          expect(invitation.x).toBeCloseTo(safe.left + 20, 1);
          expect(right(invitation)).toBeCloseTo(safe.right - 8, 1);
          expect(title.x).toBeCloseTo(safe.left + 20, 1);
        } else {
          expect(title.x).toBeCloseTo(safe.left + 16, 1);
        }

        // The room above the question and below it split 0.78 : 1, also when each is at its least,
        // which puts the question a little above the middle of the room above the dock.
        const above = frames.frame(byTestId(container, "stage-above")).height;
        const below = frames.frame(byTestId(container, "stage-below")).height;
        expect(Math.abs(above - 0.78 * below)).toBeLessThan(1.5);
        // The ways to begin stand under the question at an accessibility size, in the same room.
        if (below > 24.5 && fontScale < 2) {
          const room = frames.frame(dock).y - stage.y;
          const centre = (invitation.y + invitation.height / 2 - stage.y) / room;
          expect(centre).toBeGreaterThan(0.4);
          expect(centre).toBeLessThan(0.5);
        }

        // At rest the bar is the thread's own 48-point capsule.
        // (Forty-eight points inside its hairline rim, as the thread's own.)
        expect(Math.abs(bar.height - 48)).toBeLessThanOrEqual(1);

        // The ways to begin: in the dock, right above the bar, at the default size; centred in a
        // wide pane. At an accessibility size, rows that scroll with the stage under the question.
        const starters = byTestId(container, "starters");
        if (fontScale < 2) {
          expect(dock.contains(starters), "the ways to begin are not in the dock").toBe(true);
          const row = frames.frame(starters);
          expect(bottom(row)).toBeLessThanOrEqual(bar.y + 0.5);
          expect(bar.y - bottom(row)).toBeLessThanOrEqual(8.5);
          if (centered)
            expect(Math.abs(centreX(row) - centreX(frames.frame(dock)))).toBeLessThan(1);
        } else {
          expect(dock.contains(starters), "the ways to begin stand over the screen").toBe(false);
          expect(frames.frame(starters).y).toBeGreaterThan(bottom(invitation));
        }
        let previousBottom = frames.frame(starters).y;
        for (const { detail, title } of suggestions) {
          const pick = starters.querySelector(`[aria-label="${title}, ${detail}"]`)!;
          const dismiss = starters.querySelector(`[aria-label="Dismiss ${title}"]`)!;
          const row = frames.frame(pick.parentElement!);
          const target = frames.frame(dismiss);
          expect(row.width).toBeCloseTo(frames.frame(starters).width, 1);
          expect(row.y).toBeGreaterThanOrEqual(previousBottom - 0.5);
          expect(target.width).toBeGreaterThanOrEqual(44);
          expect(target.height).toBeGreaterThanOrEqual(44);
          if (fontScale < 2) {
            expect(target.x).toBeGreaterThanOrEqual(right(frames.frame(pick)) - 0.5);
          } else {
            expect(target.y).toBeGreaterThanOrEqual(bottom(frames.frame(pick)) - 0.5);
            expect(right(target)).toBeCloseTo(right(row) - 1, 1);
            expect(readableAboveDock(frames, dismiss, dock)).toBe(true);
            expect(readableAboveDock(frames, textElement(pick, detail), dock)).toBe(true);
          }
          previousBottom = bottom(row);
        }
      });
});

describe("Home's composer", () => {
  it("keeps the field and suggestions in place when a usage limit arrives", async () => {
    const phone = layoutPhones[0]!;
    const { container, frames } = await home(phone, 1, { live: true, root: true });
    const bar = byTestId(container, "composer-bar");
    const starters = byTestId(container, "starters");
    const host = liveClient!;
    const main = host.getSnapshot().environments.find((env) => env.kind === "main")!;
    const catalog = main.harnessCatalogs.find((item) => item.driverKind === "codex")!;
    await act(async () => {
      host.setHarnessCatalog(main.id, {
        ...catalog,
        connections: catalog.connections.map((connection) => ({
          ...connection,
          usage: {
            limitReached: true,
            observedAt: new Date().toISOString(),
            windows: [
              {
                label: "weekly",
                usedPercent: 100,
                resetsAt: new Date(Date.now() + 86400000).toISOString(),
              },
            ],
          },
        })),
      });
    });
    const loaded = await layout(container, phone.window);
    const dismiss = container.querySelector('[aria-label="Close"]');
    expect(dismiss).not.toBeNull();
    expect(loaded.frame(bar)).toEqual(frames.frame(bar));
    expect(loaded.frame(starters)).toEqual(frames.frame(starters));
    expect(bottom(loaded.frame(dismiss!))).toBeLessThanOrEqual(loaded.frame(starters).y);
  });

  it("takes suggestions out of the keyboard's path before JS has received focus", async () => {
    geometry.keyboardProgress = 0.1;
    const { container, frames } = await home(layoutPhones[0]!, 1, { live: true, root: true });
    expect(frames.frame(byTestId(container, "starters")).height).toBe(0);
    expect(frames.frame(byTestId(container, "composer-bar")).height).toBeGreaterThan(0);
  });

  for (const fontScale of layoutTextSizes)
    it(`keeps the input's hit area fixed as suggestions arrive at text size ${fontScale}`, async () => {
      const phone = layoutPhones[0]!;
      const { container } = await home(phone, fontScale, { live: true, root: true });
      const field = container.querySelector("textarea")!;
      const changeAccess = async (rule: "refuse" | "allow") => {
        await act(async () => {
          await liveClient!.dispatch({
            type: "access.set",
            change: {
              kind: "plugin",
              pluginId: "plg_suggestions",
              source: { kind: "plugin" },
              rule,
            },
            idempotencyKey: crypto.randomUUID(),
          });
        });
        return layout(container, phone.window);
      };
      const empty = await changeAccess("refuse");
      expect(container.querySelector('[data-testid="starters"]')).toBeNull();
      const bar = empty.frame(byTestId(container, "composer-bar"));
      const loaded = await changeAccess("allow");
      expect(container.querySelector("textarea")).toBe(field);
      expect(loaded.frame(byTestId(container, "composer-bar"))).toEqual(bar);
      const starters = byTestId(container, "starters");
      const dock = byTestId(container, "composer-dock-stack");
      const ground = byTestId(container, "composer-dock-ground");
      for (const button of starters.querySelectorAll('[role="button"]')) {
        if (dock.contains(button)) {
          expect(bottom(loaded.frame(button))).toBeLessThanOrEqual(bar.y);
        } else {
          // Large text scrolls behind the dock. The dock must be on top wherever they intersect.
          expect(readableAboveDock(loaded, button, dock)).toBe(true);
          const visible = loaded.visible(button);
          if (visible && overlaps(visible, bar))
            expect(coveringOf(container, loaded, button)).toContain(ground);
        }
      }
    });

  for (const phone of layoutPanes)
    it(`rests as the one-line capsule with a draft, leaving the ways to begin behind, on ${phone.name}`, async () => {
      const { container, frames } = await home(phone, 1, {
        live: true,
        text: "Find flights to Lisbon\nwith a window seat",
      });
      expect(frames.settled, "the layout never comes to rest").toBe(true);
      expect(
        Math.abs(frames.frame(byTestId(container, "composer-bar")).height - 48),
      ).toBeLessThanOrEqual(1);
      expect(byTestId(container, "composer-rest-line").textContent).toBe("Find flights to Lisbon");
      expect(container.querySelector('[data-testid="starters"]')).toBeNull();
      // Focused, it opens and shows which AI the task would start on.
      await act(async () => container.querySelector("textarea")!.focus());
      const open = await layout(container, phone.window);
      expect(open.frame(byTestId(container, "composer-bar")).height).toBeGreaterThan(48.5);
      expect(container.querySelector('[data-testid="composer-rest-line"]')).toBeNull();
      expect(textElement(container, "GPT-5.6-Sol")).toBeTruthy();
    });

  for (const phone of layoutPhones)
    it(`moves the place line above the field when typing on ${phone.name}`, async () => {
      const { container, frames: rest } = await home(phone, 1, { live: true, root: true });
      const field = container.querySelector("textarea")!;
      const control = () => byTestId(container, "task-place");
      expect(rest.frame(control()).y).toBeGreaterThanOrEqual(
        bottom(rest.frame(textElement(container, heading))),
      );
      expect(byTestId(container, "stage-invitation").contains(control())).toBe(true);
      geometry.keyboardProgress = 1;
      await act(async () => field.focus());
      const typing = await layout(container, phone.window);
      expect(typing.settled).toBe(true);
      expect(container.querySelectorAll('[data-testid="task-place"]')).toHaveLength(1);
      expect(byTestId(container, "composer-dock-stack").contains(control())).toBe(true);
      expect(container.textContent).not.toContain(heading);
      expect(bottom(typing.frame(control()))).toBeLessThanOrEqual(
        typing.frame(byTestId(container, "composer-bar")).y,
      );
      expect(typing.frame(control()).height).toBeGreaterThanOrEqual(44);
      expect(container.querySelector("textarea")).toBe(field);
      // Blur arrives before keyboardDidHide. The invitation can already fade in while
      // the keyboard still reports its full height.
      await act(async () => field.blur());
      await layout(container, phone.window);
      expect(container.textContent).toContain(heading);
      expect(byTestId(container, "stage-invitation").contains(control())).toBe(true);
      expect(container.querySelectorAll('[data-testid="task-place"]')).toHaveLength(1);
      expect(container.querySelector("textarea")).toBe(field);
    });

  const folders = {
    short: "/Users/ana/acme",
    // As deep as a folder may be.
    deep: `/Users/person/${"proposals-2026/".repeat(68)}`.slice(0, threadFolderMaxBytes),
    // As long a name as a disk allows.
    "long-named": `/Users/person/Clients/${"northwind-traders-".repeat(13)}final`,
  };
  for (const phone of layoutPhones)
    for (const fontScale of [1, 1.6])
      for (const [kind, folder] of Object.entries(folders))
        it(`fits a long group and a ${kind} folder by its name on one row each at ${fontScale}× on ${phone.name}`, async () => {
          const { container, frames: rest } = await home(phone, fontScale, {
            folder,
            group: "Quarterly planning with the leadership team",
            live: true,
            root: true,
          });
          const field = container.querySelector("textarea")!;
          const fits = (frames: Frames) => {
            expect(frames.settled).toBe(true);
            const line = byTestId(container, "task-place");
            const edges = frames.frame(line);
            const parts = [...line.children];
            expect(parts.map((part) => part.textContent)).toEqual([
              expect.stringMatching(/^Run on /u),
              // The folder's icon and its own name.
              folderName(folder),
              "in Quarterly planning with the leadership team",
            ]);
            for (const part of parts) {
              const frame = frames.frame(part);
              expect(frame.height).toBeGreaterThanOrEqual(44);
              expect(frame.x).toBeGreaterThanOrEqual(edges.x - 0.5);
              expect(frame.x + frame.width).toBeLessThanOrEqual(edges.x + edges.width + 0.5);
            }
            for (const [index, part] of parts.entries())
              for (const other of parts.slice(index + 1))
                expect(overlaps(frames.frame(part), frames.frame(other))).toBe(false);
            expect(edges.x).toBeGreaterThanOrEqual(phone.insets.left);
            expect(edges.x + edges.width).toBeLessThanOrEqual(
              phone.window.width - phone.insets.right,
            );
            // The folder takes one row, as the computer does, however deep it is: its name stands
            // whole, and only a name longer than the row gives way to an ellipsis.
            const [computer, place] = parts;
            expect(frames.frame(place!).height).toBe(frames.frame(computer!).height);
            const name = [...place!.querySelectorAll('[data-rn="Text"]')].find(
              (element) => element.textContent === folderName(folder),
            )!;
            expect(frames.cut(name)).toBe(kind === "long-named");
            expect(frames.shown(name).length).toBeGreaterThan(0);
          };
          fits(rest);
          geometry.keyboardProgress = 1;
          await act(async () => field.focus());
          const typing = await layout(container, phone.window);
          fits(typing);
          const bar = typing.frame(byTestId(container, "composer-bar"));
          const place = byTestId(container, "task-place");
          const line = typing.visible(place)!;
          expect(bottom(line)).toBeLessThanOrEqual(bar.y);
          // Its top stands above the keyboard too, with the field under it: a line taller than its
          // share of that room scrolls there, every name within reach.
          const keyboard = 300;
          expect(bottom(bar) - line.y).toBeLessThanOrEqual(
            phone.window.height - keyboard - phone.insets.top,
          );
          for (const part of place.children)
            expect(reachable(typing, part, phone.window)).toBe(true);
          expect(container.querySelector("textarea")).toBe(field);
        });

  it("restores the question during Android Back while the field still has focus", async () => {
    const { Platform } = await import("react-native");
    const platform = Platform.OS;
    try {
      Object.assign(Platform, { OS: "android" });
      const phone = layoutPhones[0]!;
      const { container } = await home(phone, 1, { live: true, root: true });
      const field = container.querySelector("textarea")!;
      geometry.keyboardProgress = 1;
      await act(async () => field.focus());
      expect(container.textContent).not.toContain(heading);
      await act(async () => geometry.keyboardListeners.get("keyboardWillHide")!());
      expect(document.activeElement).toBe(field);
      expect(container.textContent).toContain(heading);
      expect(container.querySelectorAll('[data-testid="task-place"]')).toHaveLength(1);
      await act(async () => geometry.keyboardListeners.get("keyboardWillShow")!());
      expect(container.textContent).not.toContain(heading);
    } finally {
      Object.assign(Platform, { OS: platform });
    }
  });

  it("keeps the place line below the question while typing in a tall pane", async () => {
    const phone = layoutPanes.at(-1)!;
    const { container } = await home(phone, 1, { live: true, root: true });
    geometry.keyboardProgress = 1;
    await act(async () => container.querySelector("textarea")!.focus());
    const typing = await layout(container, phone.window);
    expect(typing.settled).toBe(true);
    expect(
      byTestId(container, "stage-invitation").contains(byTestId(container, "task-place")),
    ).toBe(true);
    expect(container.textContent).toContain(heading);
  });

  for (const phone of layoutPhones)
    it(`keeps the model readable with a remembered second computer on ${phone.name}`, async () => {
      const { container } = await home(phone, 1, {
        live: true,
        root: true,
        text: "Check disk space",
      });
      const { newTaskExecution } = await import("@opensteer/client/host");
      const host = liveClient!;
      const snapshot = host.getSnapshot();
      const other = snapshot.environments.find((env) => env.name === "Alex's MacBook Pro")!;
      const selection = newTaskExecution(
        { ...snapshot, chosenEnvironmentId: other.id },
        undefined,
      ).selection!;
      await act(async () => {
        await host.rememberExecution({ selection });
        container.querySelector("textarea")!.focus();
      });
      const frames = await layout(container, phone.window);
      expect(frames.settled).toBe(true);
      expect(
        byTestId(container, "stage-invitation").contains(byTestId(container, "task-place")),
      ).toBe(true);
      const picker = container.querySelector('[aria-label^="AI: "]')!;
      const model = frames.frame(picker);
      const computer = frames.frame(byTestId(container, "task-place"));
      const send = frames.frame(container.querySelector('[aria-label="Send message"]')!);
      expect(frames.cut(picker.querySelector('[data-rn="Text"]')!)).toBe(false);
      expect(model.y + model.height / 2).toBeCloseTo(send.y + send.height / 2, 0);
      expect(overlaps(model, computer)).toBe(false);
      expect(overlaps(computer, send)).toBe(false);
      expect(frames.visible(byTestId(container, "task-place"))).toEqual(computer);
    });

  for (const phone of layoutPanes)
    it(`opens as the field takes the keyboard on ${phone.name}`, async () => {
      const { container } = await home(phone, 1, { live: true });
      expect(container.querySelector('[aria-label="Add a reference"]')).toBeNull();
      const field = container.querySelector("textarea");
      if (!field) throw new Error("No field");
      await act(async () => field.focus());
      const frames = await layout(container, phone.window);
      expect(frames.settled, "the layout never comes to rest").toBe(true);
      expect(frames.frame(byTestId(container, "composer-bar")).height).toBeGreaterThan(48.5);
      expect(container.querySelector('[aria-label="Add a reference"]')).toBeNull();
      expect(container.querySelector('[aria-label^="AI: "]')).not.toBeNull();
      expect(container.querySelector('[data-testid="starters"]')).toBeNull();
    });

  it("puts a way to begin in the field, and sends nothing", async () => {
    const { container } = await home(layoutPhones[0]!, 1, { live: true });
    const starter = container.querySelector('[aria-label="Find a flight, Kyoto, mid-March"]');
    if (!starter) throw new Error(`No starter: ${container.textContent ?? ""}`);
    await act(async () => (starter as HTMLElement).click());
    expect(container.querySelector("textarea")?.value).toBe(suggestions[0]!.text);
    expect(container.textContent).not.toMatch(/Not started|Couldn/u);
  });
});
