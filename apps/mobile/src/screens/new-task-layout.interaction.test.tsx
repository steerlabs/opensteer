// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DictationController } from "@opensteer/client/dictation";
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
  inside,
  layout,
  layoutWindow,
  overlaps,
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
 * Here the heading and the composer never cover each other at rest; Home's Needs-you card, with
 * one request or many, scrolls above a composer that stays whole on screen; and the stage holds:
 * it starts right under the bar, cleared once; nothing is drawn outside the pane's insets; the
 * question stands at the optical centre of the room above the dock (0.78 : 1, or 1 : 1 under the
 * card); the bar rests as the 48-point capsule and opens for a draft or the keyboard; the ways to
 * begin sit in the dock above it at rest, centred in a wide pane, and leave when the bar opens or
 * a request waits; beside the vertical bar the content keeps 20 points from the screen's edge and
 * 8 from the bar.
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
  useSafeAreaInsets: () => geometry.insets,
  useSafeAreaFrame: () => ({ ...geometry.frame, x: 0, y: 0 }),
  SafeAreaProvider: (props: { children?: ReactNode }) => props.children,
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
vi.mock("../thread/first-message-started.js", () => ({ FirstMessageStarted: () => null }));
vi.mock("../thread/settings/engine-mark.js", () => ({ EngineMark: () => null }));
vi.mock("../voice/cursor-mark.js", () => ({ PillMic: () => null, VoiceCursor: () => null }));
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
vi.mock("../platform/attachment-draft-files.js", () => ({
  openChatDraftFile: () => undefined,
  pickChatFile: async () => null,
  pickChatPhoto: async () => null,
  removeChatDraftFile: () => undefined,
  shareChatAttachment: async () => undefined,
}));
vi.mock("../ui/notifications-context.js", () => ({
  useMobileNotifications: () => ({
    enterThread: () => () => undefined,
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
    drafts: liveDrafts ?? {
      getKeyVersion: () => 0,
      readDictatedText: () => null,
      readDraft: () => (typed.text === null ? null : { text: typed.text }),
      readDraftUnsaved: () => false,
      subscribeKey: () => () => undefined,
      writeDraft: async (_deployment: string, _user: string, _key: string, text: string) => {
        typed.text = text;
      },
    },
  }),
  useMobileSelector: <Value,>(select: (snapshot: { readonly rows: readonly [] }) => Value) =>
    select({ rows: [] }),
}));

// The list Home's card leads to is not drawn here; only the card is.
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => null,
}));
vi.mock("../threads/task-row.js", () => ({ TaskRowView: () => null, taskTextInset: 44 }));
vi.mock("../thread/connected-agent-line.js", () => ({ ConnectedAgentLine: () => null }));
vi.mock("../top-level.js", () => ({ openTopLevel: () => null }));

const { HeldNewTaskPane, NewTaskPane } = await import("./new-task.js");
const { NeedsYouCardView } = await import("./needs-you.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
let liveClient: MockHostClient | null = null;
let liveDrafts: ReturnType<typeof createThreadDraftStore> | null = null;
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  liveClient?.dispose();
  liveClient = null;
  liveDrafts = null;
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  typed.text = null;
});

const heading = "What do you want to get done?";
const cardTitle = "Book flights and a hotel for the Lisbon offsite with the whole design team";
const cardAsk = "Approve paying for the refundable fares before the prices change on Friday?";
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
  options: { readonly live?: boolean; readonly text?: string; readonly waiting?: number } = {},
): Promise<{ readonly container: HTMLElement; readonly frames: Frames }> {
  geometry.insets = phone.insets;
  geometry.frame = phone.window;
  Object.assign(layoutWindow, phone.window, { fontScale });
  typed.text = options.text ?? null;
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
    if (options.text !== undefined) {
      const { deploymentId, user } = liveClient.getSnapshot();
      await liveDrafts.writeDraft(
        deploymentId!,
        user!.id,
        newTaskDraftKey(homeDraftId),
        options.text,
      );
    }
  }
  const { paneTop, topInset } = posture(phone);
  const waiting =
    options.waiting === undefined ? undefined : (
      <NeedsYouCardView
        ask={cardAsk}
        count={options.waiting}
        onMore={() => undefined}
        onOpen={() => undefined}
        title={cardTitle}
      />
    );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={{ height: phone.window.height, paddingTop: paneTop, width: phone.window.width }}>
        <View style={{ flex: 1 }}>
          {liveClient === null ? (
            <HeldNewTaskPane
              avoidKeyboard
              connection={null}
              deploymentId="dep_mock"
              name="Studio Mac"
              topInset={topInset}
              userId={"usr_mock" as never}
              waiting={waiting}
            />
          ) : (
            <NewTaskPane
              autoFocus={false}
              avoidKeyboard
              deploymentId={liveClient.getSnapshot().deploymentId!}
              hostClient={liveClient}
              onStarted={() => false}
              topInset={topInset}
              waiting={waiting}
            />
          )}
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

describe("the Tasks screen's heading and its composer", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`never cover each other on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await home(phone, fontScale);
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        expect(
          textFaults(frames, { column: readingColumn(phone) }),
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
          textFaults(frames, { column: readingColumn(phone) }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const dock = byTestId(container, "composer-dock-stack");
        // Where the task would run: the computer, on one line, never a path across the screen.
        const context = textElement(container, "Studio Mac");
        expect(frames.shown(context), "the computer's name is cut").toBe("Studio Mac");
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
          textFaults(frames, { column: readingColumn(phone) }),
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

describe("Home's Needs-you card above the composer", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      for (const count of [1, 12])
        it(`leaves the composer whole under ${count} waiting on ${phone.name} at text size ${fontScale}`, async () => {
          const { container, frames } = await home(phone, fontScale, { waiting: count });
          expect(frames.settled, "the layout never comes to rest").toBe(true);
          // The task and its ask give up their ends to keep to one line each; nothing else does.
          expect(
            textFaults(frames, {
              column: readingColumn(phone),
              preview: (words) => words === cardTitle || words === cardAsk,
            }),
            "a text a person reads is broken or cut",
          ).toEqual([]);
          const dock = byTestId(container, "composer-dock-stack");
          const screen = { height: phone.window.height, width: phone.window.width, x: 0, y: 0 };
          expect(inside(frames.frame(dock), screen), "the composer leaves the screen").toBe(true);
          const card = container.querySelector(`[aria-label^="Needs you: "]`);
          if (!card) throw new Error("No card");
          expect(card.getAttribute("aria-label")).toBe(
            count === 1
              ? `Needs you: ${cardTitle}, ${cardAsk}`
              : `Needs you: ${cardTitle}, ${cardAsk}, 1 of ${count}`,
          );
          // What the card is, said in words above it, whole, and clear of the card.
          const label = textElement(container, "Needs you");
          expect(frames.shown(label), "the card's label is cut").toBe("Needs you");
          expect(bottom(frames.frame(label))).toBeLessThanOrEqual(frames.frame(card).y + 0.5);
          expect(
            readableAboveDock(frames, label, dock),
            "the card's label can't be brought out from behind the composer",
          ).toBe(true);
          const words = [
            textElement(container, cardTitle),
            textElement(container, cardAsk),
            ...(count === 1
              ? []
              : [
                  textElement(container, `1 of ${count}`),
                  textElement(container, "11 more need you"),
                ]),
          ];
          for (const [index, text] of words.entries()) {
            expect(frames.cut(text) && index > 1, `"${text.textContent}" is cut`).toBe(false);
            expect(
              readableAboveDock(frames, text, dock),
              `"${text.textContent}" can't be brought out from behind the composer`,
            ).toBe(true);
            for (const other of words.slice(index + 1))
              expect(
                overlaps(frames.frame(text), frames.frame(other)),
                `"${text.textContent}" and "${other.textContent}" overlap`,
              ).toBe(false);
          }
          // The card stands first, pinned at the top of the stage, above the invitation, and
          // neither covers the other.
          const title = textElement(container, heading);
          expect(frames.frame(card).y).toBeLessThan(frames.frame(title).y);
          expect(overlaps(frames.frame(card), frames.frame(title))).toBe(false);
          // The card stands within the screen's width: a long task gives up its end, not its row.
          expect(right(frames.frame(card))).toBeLessThanOrEqual(
            phone.window.width - phone.insets.right + 0.5,
          );
          // One thing to answer at a time: no ways to begin while a request waits.
          expect(container.querySelector('[data-testid="starters"]')).toBeNull();
          // The question stands halfway between the card and the dock.
          const above = frames.frame(byTestId(container, "stage-above")).height;
          const below = frames.frame(byTestId(container, "stage-below")).height;
          expect(Math.abs(above - below)).toBeLessThan(1);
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
            preview: (words) => words === "Mac mini · Opensteer",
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

        // How the column stands: centred where it floats clear of its gutters, a strong leading
        // edge where it touches them, and beside the vertical bar 20 from the edge, 8 from the bar.
        const centered = safe.right - safe.left >= 592;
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
  for (const phone of layoutPanes)
    it(`opens for a draft and leaves the ways to begin behind on ${phone.name}`, async () => {
      const { container, frames } = await home(phone, 1, {
        live: true,
        text: "Find flights to Lisbon",
      });
      expect(frames.settled, "the layout never comes to rest").toBe(true);
      expect(frames.frame(byTestId(container, "composer-bar")).height).toBeGreaterThan(48.5);
      // Open, the bar shows which AI the task would start on.
      expect(textElement(container, "GPT-5.6-Sol")).toBeTruthy();
      expect(container.querySelector('[data-testid="starters"]')).toBeNull();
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
      expect(container.querySelector('[aria-label="Add a reference"]')).not.toBeNull();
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
