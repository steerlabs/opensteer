// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DictationController } from "@opensteer/client/dictation";
import { mainDoneTasks, taskList } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { MemoryPrivateFilesystem } from "@opensteer/client/test-support";
import { createThreadDraftStore } from "../client/thread-drafts.js";
import {
  layoutPhones,
  layoutTextSizes,
  type LayoutPhone,
} from "../../test-support/layout-phones.js";
import {
  layout,
  layoutWindow,
  textElement,
  type Frames,
  type Rect,
} from "../../test-support/yoga-frames.js";

/*
 * Tasks with tasks open, laid out by React Native's own layout engine on the smallest phone and
 * beside iPhone Duo's vertical bar, at the default and the largest text size. What can go wrong:
 * - the rows' titles, the question over them and the links after them start on different edges,
 *   so the list reads as pieces rather than one column;
 * - a row's mark moves its title, so titles start wherever their marks end;
 * - an asking row's question wraps, or a row that asks nothing grows a second line;
 * - a row is shorter than a calm row, or than a finger;
 * - the question over the list pushes every task off the screen at a large text size.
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

// The gate is not drawn here; only what stands once the computer has answered.
vi.mock("../screens/deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => null,
}));
vi.mock("../thread/connected-agent-line.js", () => ({ ConnectedAgentLine: () => null }));
// A full row's subject tile and an agent's mark are drawn elsewhere; plain rows wear neither.
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => null }));
vi.mock("../screens/external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));

const { NewTaskPane } = await import("../screens/new-task.js");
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
});

const heading = "What do you want to get done?";

/** Tasks on a phone's pane, its list drawn as the Home's first root draws it. */
async function tasks(
  phone: LayoutPhone,
  fontScale: number,
  options: { readonly withDone?: boolean } = {},
): Promise<{
  readonly container: HTMLElement;
  readonly frames: Frames;
  readonly host: MockHostClient;
}> {
  geometry.insets = phone.insets;
  geometry.frame = phone.window;
  Object.assign(layoutWindow, phone.window, { fontScale });
  const host = new MockHostClient({ latencyMs: 0 });
  liveClient = host;
  liveDrafts = createThreadDraftStore({
    filePath: "/private/drafts.json",
    now: () => new Date("2026-11-11T10:00:00Z"),
    privateFiles: new MemoryPrivateFilesystem(),
  });
  await Promise.all([host.load(), liveDrafts.load()]);
  if (options.withDone) {
    vi.spyOn(host, "loadDoneTasks").mockResolvedValue(undefined);
    const snapshot = host.getSnapshot();
    const withDone = {
      ...snapshot,
      doneTasks: {
        [mainDoneTasks]: {
          entries: [],
          window: { ...snapshot.tasks!.window, hasMore: false, totalItems: 2 },
        },
      },
    };
    vi.spyOn(host, "getSnapshot").mockImplementation(() => withDone);
  }
  const verticalBar = phone.insets.left !== phone.insets.right;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View
        style={{
          height: phone.window.height,
          paddingTop: verticalBar ? 0 : phone.header,
          width: phone.window.width,
        }}
      >
        <View style={{ flex: 1 }}>
          <NewTaskPane
            autoFocus={false}
            avoidKeyboard
            deploymentId={host.getSnapshot().deploymentId!}
            hostClient={host}
            onStarted={() => false}
            tasks={{
              onOpenDone: () => undefined,
              onOpenScheduled: () => undefined,
              onOpenTask: () => undefined,
              scrollRef: { current: null },
            }}
            topInset={verticalBar ? phone.insets.top : 0}
          />
        </View>
      </View>,
    ),
  );
  return { container, frames: await layout(container, phone.window), host };
}

function byTestId(container: Element, id: string): Element {
  const found = container.querySelector(`[data-testid="${id}"]`);
  if (!found) throw new Error(`No ${id}: ${container.textContent ?? ""}`);
  return found;
}

const bottom = (rect: Rect): number => rect.y + rect.height;
const centreX = (rect: Rect): number => rect.x + rect.width / 2;

/** Each drawn row: its mark's column, its texts in order, and the row itself. */
function rows(container: Element) {
  return [...container.querySelectorAll('[data-testid="task-row-mark"]')].map((mark) => {
    const row = mark.closest('[role="button"]')!;
    return { mark, row, texts: [...row.querySelectorAll('[data-rn="Text"]')] };
  });
}

describe("the open tasks under Home's question", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`start every title, the question and the links on one edge on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames, host } = await tasks(phone, fontScale);
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        const drawn = rows(container);
        const shared = taskList(host.getSnapshot(), { personTasksOnly: true });
        expect(drawn).toHaveLength(shared.working.length + shared.ready.length);
        const title = frames.frame(textElement(byTestId(container, "open-tasks-head"), heading));
        const edge = title.x;
        // The stage's own gutter: 16 points, or 20 beside the vertical bar.
        const gutter = phone.insets.left + (phone.insets.left !== phone.insets.right ? 20 : 16);
        expect(edge).toBeCloseTo(gutter + 12, 1);
        for (const { mark, row, texts } of drawn) {
          const markFrame = frames.frame(mark);
          // The mark's column is centred on the stage's gutter, and the title starts after it.
          expect(centreX(markFrame)).toBeCloseTo(gutter, 1);
          expect(frames.frame(texts[0]!).x).toBeCloseTo(edge, 1);
          // A calm row, never smaller than a finger.
          expect(frames.frame(row).height).toBeGreaterThanOrEqual(52 - 0.5);
          // One line of title, cut at its end if it must be.
          expect(frames.cut(texts[0]!) ? frames.ellipsis(texts[0]!) : "end").toBe("end");
        }
        // Show more and the first link on the line (Scheduled alone when Done is empty) start on
        // the same edge.
        const links = ["Scheduled", "Show more"].flatMap((words) => {
          const found = [...container.querySelectorAll('[data-rn="Text"]')].find(
            (text) => text.textContent === words,
          );
          return found === undefined ? [] : [found];
        });
        expect(links.length).toBeGreaterThanOrEqual(1);
        for (const link of links)
          expect(frames.frame(link).x, link.textContent ?? "").toBeCloseTo(edge, 1);
      });

  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`say what an asking task asks in one more line, and nothing more for the rest, on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await tasks(phone, fontScale);
        const drawn = rows(container);
        const asking = drawn.filter(({ row }) =>
          /, asks: |waiting for your answer/u.test(row.getAttribute("aria-label") ?? ""),
        );
        expect(asking.length, "the mock lists no asking task").toBeGreaterThan(0);
        for (const { row, texts } of drawn) {
          const asks = asking.some((each) => each.row === row);
          expect(texts).toHaveLength(asks ? 2 : 1);
          if (!asks) continue;
          const [title, ask] = texts.map((text) => frames.frame(text));
          // Under the title, on its edge, one line.
          expect(ask!.y).toBeGreaterThanOrEqual(bottom(title!) - 0.5);
          expect(ask!.x).toBeCloseTo(title!.x, 1);
          expect(ask!.height).toBeLessThan(2 * 21 * Math.min(fontScale, 1.6));
        }
        // What asks comes first, then a little air before the rest.
        const firstQuiet = drawn.findIndex((each) => !asking.includes(each));
        if (firstQuiet > 0) {
          const gap =
            frames.frame(drawn[firstQuiet]!.row).y -
            bottom(frames.frame(drawn[firstQuiet - 1]!.row));
          expect(gap).toBeGreaterThanOrEqual(12);
        }
      });

  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`leaves the first task in view under the question on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await tasks(phone, fontScale);
        const dock = frames.frame(byTestId(container, "composer-dock-stack"));
        const first = frames.frame(rows(container)[0]!.row);
        expect(bottom(first)).toBeLessThanOrEqual(dock.y + 0.5);
      });

  it("stands Done on the titles' edge with Scheduled beside it on the same line when Done is non-empty", async () => {
    const { container, frames } = await tasks(layoutPhones[0]!, 1, { withDone: true });
    expect(frames.settled, "the layout never comes to rest").toBe(true);
    const title = frames.frame(textElement(byTestId(container, "open-tasks-head"), heading));
    const done = frames.frame(textElement(container, "Done"));
    const scheduled = frames.frame(textElement(container, "Scheduled"));
    expect(done.x).toBeCloseTo(title.x, 1);
    expect(scheduled.x).toBeGreaterThan(done.x + done.width);
    expect(Math.abs(scheduled.y - done.y)).toBeLessThan(1);
  });
});
