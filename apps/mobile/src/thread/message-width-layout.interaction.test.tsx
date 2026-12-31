// @vitest-environment happy-dom
import { groupTranscriptEntries, type MessageEntry } from "@opensteer/client/host";
import { createId } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { MobileClient } from "../client/mobile-client.js";
import { layoutPanes } from "../../test-support/layout-phones.js";
import { layout, layoutWindow, textElement } from "../../test-support/yoga-frames.js";

/*
 * A conversation's messages, laid out by React Native's own layout engine: a long one is given
 * most of the column, a short one no more than its words, and each still stands on its own side.
 */

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ ...layoutWindow, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
vi.mock("react-native-svg", () => ({ default: () => null, Path: () => null }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: vi.fn() }),
  useNavigationState: () => undefined,
  useRoute: () => ({ key: "thread" }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("./place-tile.js", () => ({ PlaceTile: () => null }));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../report-mail.js", () => ({ contactSupport: vi.fn() }));
vi.mock("../ui/platform-menu.js", () => ({ MenuView: () => null }));
vi.mock("../ui/primitives.js", () => ({
  AppText: () => null,
  Notice: () => null,
  StatusDot: () => null,
  TypingDots: () => null,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/copy-mark.js", () => ({ CopyMark: () => null }));
vi.mock("../ui/shimmer.js", () => ({ Shimmer: () => null }));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null }));
vi.mock("../ui/press-scale.js", () => ({ usePressScale: () => ({}) }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/motion.js", () => ({ duration: {} }));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => null }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock("./settings/engine-mark.js", () => ({ EngineMark: () => null }));
vi.mock("./attachment-views.js", async () => ({
  MessageAttachments: () => null,
  TranscriptHostClientContext: (await import("react")).createContext(null),
}));
vi.mock("./message-hold.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    MessageHold: (props: { children: ReactNode; style?: unknown }) => (
      <View style={props.style}>{props.children}</View>
    ),
    MessageMore: () => null,
  };
});
vi.mock("../markdown/markdown.js", async () => {
  const { Text } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return { Markdown: ({ text }: { text: string }) => <Text>{text}</Text>, PlainProse: () => null };
});

const { TranscriptGroupRow } = await import("./transcript.js");
const { bubble } = await import("./bubble.js");
const { MobileClientProvider } = await import("../ui/mobile-client-context.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

const viewer = createId("user");
const app = { selection: { hostClient: null } };
const client = {
  getSnapshot: () => app,
  subscribe: () => () => undefined,
} as unknown as MobileClient;

const long = "it is on its way to us as of now ".repeat(20).trim();
/** A bubble ends with its longest line, so up to one more short word short of the room it has. */
const slack = 24;
const said = (from: "person" | "agent", body: string): MessageEntry => ({
  author:
    from === "person"
      ? { displayName: "Person", kind: "human", principalId: "person", userId: viewer }
      : { cause: "test", kind: "platform" },
  body,
  createdAt: "2026-12-30T10:00:00.000Z",
  id: `${from}:${body.length}`,
  kind: "message",
  messageKind: from === "person" ? "input" : "assistant",
  runId: null,
});

/** Where the bubble around these words starts and ends, in a column as wide as the pane. */
async function bubbleEdges(pane: number, message: MessageEntry) {
  act(() => root?.unmount());
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const [group] = groupTranscriptEntries([message], { task: false });
  await act(async () =>
    root!.render(
      <MobileClientProvider client={client}>
        <TranscriptGroupRow
          conversation
          group={group!}
          highlightRequestId={null}
          onOpenStep={() => undefined}
          onOpenThread={() => undefined}
          onToggleOpen={() => undefined}
          open={null}
          spacingTop={0}
          viewerUserId={viewer}
        />
      </MobileClientProvider>,
    ),
  );
  const frames = await layout(container, { ...layoutWindow, width: pane });
  const words = frames.frame(textElement(container, message.body));
  return { start: words.x - bubble.padX, end: words.x + words.width + bubble.padX };
}

it.each(layoutPanes.map((phone) => [phone.name, phone] as const))(
  "gives a long message most of the column on %s, on its own side",
  async (_name, phone) => {
    Object.assign(layoutWindow, phone.window, { fontScale: 1 });
    const column = phone.window.width;
    const reply = await bubbleEdges(column, said("agent", long));
    expect(reply.start).toBeCloseTo(0, 0);
    expect(reply.end).toBeLessThanOrEqual(column * 0.9 + 1);
    expect(reply.end).toBeGreaterThan(column * 0.9 - slack);
    const own = await bubbleEdges(column, said("person", long));
    expect(own.end).toBeCloseTo(column, 0);
    expect(own.start).toBeGreaterThanOrEqual(column * 0.18 - 1);
    expect(own.start).toBeLessThan(column * 0.18 + slack);
    // A short one takes no more than its words.
    const short = await bubbleEdges(column, said("agent", "Done."));
    expect(short.end).toBeLessThan(column / 2);
  },
);
