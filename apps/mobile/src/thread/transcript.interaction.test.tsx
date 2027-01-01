// @vitest-environment happy-dom

import { supportEmail } from "@opensteer/control-plane-protocol";
import type { WebViewProps } from "react-native-webview";
import { AccessibilityInfo, Linking } from "react-native";
import {
  act,
  useImperativeHandle,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react";
import { createId } from "@opensteer/core";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHATGPT_USAGE_URL,
  CHATGPT_WORKSPACE_ADMIN_REQUEST,
  groupTranscriptEntries,
  placeList,
  type AnsweredQuestionEntry,
  type DelegationEntry,
  type HostClient,
  type TranscriptFixtureSnapshot,
  type MessageEntry,
  type NodeEntry,
  type PlaceEntry,
  type NamedPlace,
  type ReasoningEntry,
  type RunEntry,
  type ToolEntry,
  type TranscriptEntry,
  type UsageLimitRecoveryModel,
} from "@opensteer/client/host";
import {
  ActiveUsageLimitContext,
  TaskHistoryContext,
  type ActiveUsageLimit,
} from "@opensteer/client/react";
import { mockComputerUseToolRefs, mockComputerUseTurn, withToolStep } from "@opensteer/client/mock";
import { MockHostClient } from "@opensteer/client/mock";
import { foldedWorkFixture, scopedTranscriptFixture } from "@opensteer/client/test-support";
import { TabIdSchema, ThreadIdSchema } from "@opensteer/core";
import { visualMediaType } from "@opensteer/shared/transcriptMedia";
import {
  TranscriptAppTabsContext,
  TranscriptSurfacesContext,
  TracePlace,
  type TranscriptAppTabs,
  type TranscriptSurfaces,
} from "./surface-chips.js";
import { SubagentSteps, TranscriptGroupRow, replyActivityKeys } from "./transcript.js";
import { AgentMemoryContext } from "./subagent-rows.js";
import { TaskScopeContext } from "./task-line.js";
import { AppCard } from "./app-card.js";
import { AppFrame } from "./app-frame.js";
import { color } from "../theme.js";
import type { MobileClient } from "../client/mobile-client.js";
import { MobileClientProvider } from "../ui/mobile-client-context.js";
import { TranscriptHostClientContext } from "./attachment-views.js";

// Exercise the actual native renderer's state and hierarchy with DOM hosts.
// The platform controls and animation drivers are outside this regression.
const appWebView = vi.hoisted(() => ({
  platform: "ios",
  props: null as WebViewProps | null,
  injectJavaScript: vi.fn<(script: string) => void>(),
}));
const copied = vi.hoisted(() => vi.fn(async (_text: string) => true));
const stack = vi.hoisted(() => ({ sheet: false }));
vi.mock("expo-clipboard", () => ({ setStringAsync: copied }));
const openSettings = vi.hoisted(() => vi.fn());
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => !stack.sheet,
  useRoute: () => ({ key: "thread" }),
  useNavigationState: (select: (state: object) => unknown) =>
    select({
      index: stack.sheet ? 1 : 0,
      routes: [
        { key: "thread", name: "Thread" },
        { key: "sheet", name: "RunningNow" },
      ],
    }),
  useNavigation: () => ({ navigate: openSettings }),
}));
vi.mock("react-native-webview", () => ({
  WebView: (
    props: WebViewProps & { ref?: Ref<{ injectJavaScript: (script: string) => void }> },
  ) => {
    appWebView.props = props;
    useImperativeHandle(props.ref, () => ({ injectJavaScript: appWebView.injectJavaScript }), []);
    const {
      source,
      style,
      containerStyle,
      incognito,
      sharedCookiesEnabled,
      thirdPartyCookiesEnabled,
      allowFileAccess,
      onMessage,
    } = props;
    return (
      <div
        data-app-webview
        data-uri={source && "uri" in source ? source.uri : ""}
        data-style={JSON.stringify(style)}
        data-container-style={JSON.stringify(containerStyle)}
        data-isolation={JSON.stringify({
          incognito,
          sharedCookiesEnabled,
          thirdPartyCookiesEnabled,
          allowFileAccess,
        })}
      >
        <button
          onClick={() =>
            onMessage?.({
              nativeEvent: { data: JSON.stringify({ type: "opensteer-app:size", height: 50_000 }) },
            } as Parameters<NonNullable<WebViewProps["onMessage"]>>[0])
          }
        >
          Report app height
        </button>
      </div>
    );
  },
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Platform: {
    get OS() {
      return appWebView.platform;
    },
    Version: "26",
  },
  Linking: { openURL: vi.fn(async () => undefined) },
  ActivityIndicator: () => <span>Loading app</span>,
  View: ({
    children,
    accessibilityLabel,
    style,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    style?: object;
  }) => (
    <div aria-label={accessibilityLabel} data-style={JSON.stringify(style)}>
      {children}
    </div>
  ),
  Image: () => <img alt="" />,
  Pressable: ({
    disabled,
    children,
    onPress,
    accessibilityState,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityState?: { expanded?: boolean; disabled?: boolean };
    accessibilityLabel?: string;
  }) => (
    <button
      disabled={disabled}
      aria-expanded={accessibilityState?.expanded}
      aria-label={accessibilityLabel}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useSafeAreaFrame: () => ({ height: 844, width: 390, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("./place-tile.js", () => ({ PlaceTile: () => null }));
vi.mock("../ui/press-scale.js", () => ({
  usePressScale: () => ({ onPressIn: undefined, onPressOut: undefined, style: undefined }),
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({
      children,
      accessibilityLabel,
    }: {
      children?: ReactNode;
      accessibilityLabel?: string;
    }) => (
      <div aria-label={accessibilityLabel} data-animated-view>
        {children}
      </div>
    ),
  },
  LayoutAnimationConfig: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: unknown) => ({ value }),
  withTiming: (value: unknown) => value,
}));
vi.mock("../ui/reduce-motion.js", () => ({ useReduceMotion: () => true }));
vi.mock("../ui/motion.js", () => ({
  appear: undefined,
  duration: {},
  bubblePop: undefined,
  bubbleRise: undefined,
  enter: undefined,
  exit: undefined,
  move: undefined,
}));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Notice: (props: {
    action: { label: string; onPress: () => void };
    detail: string;
    title: string;
  }) => (
    <div role="alert">
      {props.title}: {props.detail}
      <button onClick={props.action.onPress}>{props.action.label}</button>
    </div>
  ),
  StatusDot: () => null,
  TypingDots: () => null,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/symbol.js", () => ({
  Symbol: ({ name, tint }: { name: string; tint?: string }) => (
    <i data-symbol={name} data-tint={tint} />
  ),
}));
// The live words' one motion, marked so a test can tell what shimmers.
vi.mock("../ui/shimmer.js", () => ({
  Shimmer: (props: { readonly active: boolean; readonly children?: ReactNode }) => (
    <span data-shimmer={props.active}>{props.children}</span>
  ),
}));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => <i data-chat-orb /> }));
vi.mock("./settings/engine-mark.js", () => ({
  EngineMark: ({ driverKind }: { driverKind: string }) => <i data-engine={driverKind} />,
}));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
// The native menu's Activity item, as `messageActions` titles it.
vi.mock("./message-hold.js", () => ({
  MessageHold: (props: {
    children: ReactNode;
    onActivity?: () => void;
    onEdit?: () => void;
    onFork?: () => void;
  }) => (
    <>
      {props.children}
      <menu>
        {props.onActivity ? <button onClick={props.onActivity}>Run details</button> : null}
        {props.onEdit ? <button onClick={props.onEdit}>Edit from here</button> : null}
        {props.onFork ? <button onClick={props.onFork}>Fork from here</button> : null}
      </menu>
    </>
  ),
  MessageMore: (props: { reportId?: string; onEdit?: () => void; onFork?: () => void }) => (
    <i data-message-more={props.reportId ?? "own"}>
      {props.onEdit ? <button onClick={props.onEdit}>Edit from here</button> : null}
      {props.onFork ? <button onClick={props.onFork}>Fork from here</button> : null}
    </i>
  ),
}));
vi.mock("../ui/copy-mark.js", () => ({
  CopyMark: ({ accessibilityLabel, text }: { accessibilityLabel: string; text: string }) => (
    <span aria-label={accessibilityLabel} data-copy={text} />
  ),
}));
vi.mock("./attachment-views.js", async () => ({
  MessageAttachments: (props: { attachments: readonly unknown[]; title?: string }) =>
    props.attachments.length === 0 ? null : <i data-attachments-title={props.title} />,
  TranscriptHostClientContext: (await import("react")).createContext<
    import("@opensteer/client/host").HostClient | null
  >(null),
}));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: ({ excerpt, text }: { excerpt?: boolean; text: string }) => (
    <p data-excerpt={excerpt || undefined}>{text}</p>
  ),
  PlainProse: ({ text }: { text: string }) => <p>{text}</p>,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) void act(() => root.unmount());
  document.body.replaceChildren();
});

const run: RunEntry = {
  id: "run:a",
  kind: "run",
  replyMessageId: null,
  runId: "a",
  status: "running",
  createdAt: "2026-08-16T10:00:00.000Z",
  error: null,
};
const thought: ReasoningEntry = {
  id: "reasoning:a:1",
  kind: "reasoning",
  runId: "a",
  state: "done",
  createdAt: run.createdAt,
  completedAt: "2026-08-16T10:00:02.000Z",
  text: "This completed thought arrived in a live snapshot.",
};
const note: MessageEntry = {
  id: "message:a:1",
  kind: "message",
  messageKind: "assistant",
  runId: "a",
  createdAt: run.createdAt,
  author: { kind: "platform", cause: "test" },
  body: "Checking the result.",
};
const command: ToolEntry = withToolStep({
  id: "tool:a:1",
  kind: "tool",
  runId: "a",
  callId: "call-1",
  state: "done",
  createdAt: run.createdAt,
  completedAt: thought.completedAt,
  arguments: { command: "first-command" },
  output: { text: "done" },
  tool: { namespace: "codex", name: "shell" },
  integration: null,
  isError: false,
  streamText: "",
});

// The recorded Run that showed only these counters under its reply.
const runUsage = {
  cachedInputTokens: 115_456,
  inputTokens: 1_565,
  outputTokens: 1_424,
  reasoningTokens: 1_022,
};

/** The row as the pane draws it, holding which turns the reader opened while it is mounted. */
function PaneRow(
  props: Omit<ComponentProps<typeof TranscriptGroupRow>, "onToggleOpen" | "open">,
): ReactNode {
  const [open, setOpen] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  return (
    <TranscriptGroupRow
      {...props}
      onToggleOpen={(key, current) => setOpen((choices) => new Map(choices).set(key, !current))}
      open={open.get(props.group.key) ?? null}
    />
  );
}

function setup(
  conversation = false,
  surfaces: TranscriptSurfaces | null = null,
  viewerUserId: string | null = null,
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const onOpenStep = vi.fn();
  const onOpenActivity = vi.fn();
  const onOpenThread = vi.fn();
  // The pane's memory of what the reader opened, its own for each pane.
  const memory = new Map<string, boolean>();
  return {
    container,
    memory,
    onOpenActivity,
    onOpenThread,
    onOpenStep,
    /** Draws nothing, as a list does a row it scrolled out of its mounted window. */
    clear() {
      void act(() => root.render(null));
    },
    render(
      entries: TranscriptEntry[],
      grouping: Parameters<typeof groupTranscriptEntries>[1] = {},
      /** Whether the Host is in reach. */
      live = true,
      around: (row: ReactNode) => ReactNode = (row) => row,
    ) {
      const groups = groupTranscriptEntries(entries, { task: !conversation, ...grouping });
      const group = groups[0];
      if (!group) throw new Error("Missing turn");
      void act(() =>
        root.render(
          <AgentMemoryContext value={memory}>
            <TranscriptSurfacesContext value={surfaces}>
              {around(
                <PaneRow
                  activityKey={replyActivityKeys(groups).get(group.key) ?? null}
                  conversation={conversation}
                  group={group}
                  highlightRequestId={null}
                  live={live}
                  onOpenActivity={onOpenActivity}
                  onOpenStep={onOpenStep}
                  onOpenThread={onOpenThread}
                  spacingTop={0}
                  viewerUserId={viewerUserId}
                />,
              )}
            </TranscriptSurfacesContext>
          </AgentMemoryContext>,
        ),
      );
    },
  };
}

function press(container: HTMLElement, text: string): void {
  const button = [...container.querySelectorAll("button")].find(
    (item) => item.textContent?.includes(text) || item.getAttribute("aria-label") === text,
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  act(() => button.click());
}

/** A copy of a call as another call, with the step the Home would record for that one. */
function recall(
  { step: _step, ...entry }: ToolEntry,
  changes: Partial<Omit<ToolEntry, "step">>,
): ToolEntry {
  return withToolStep({ ...entry, ...changes });
}

// Failure is information, read the same on web and mobile: a failed step's glyph
// turns amber and its row says "failed"; its group keeps its own glyph and counts
// what failed in words. Never the run's red, which only a failed Run wears.
it("says a failed step failed, with an amber glyph, and counts it on its group's line", () => {
  const failedCommand = recall(command, {
    id: "tool:a:2",
    callId: "call-2",
    state: "failed",
    isError: true,
    arguments: { command: "second-command" },
    output: { text: "exit 1" },
  });
  const { container, render } = setup(false);
  render([{ ...run, status: "completed" }, command, failedCommand]);
  act(() => statusLine(container).click());
  const group = [...container.querySelectorAll("button")].find(
    (item) => item.getAttribute("aria-expanded") === "false",
  )!;
  expect(group.textContent).toMatch(/1 failed$/u);
  expect(group.querySelector("[data-tint]")?.getAttribute("data-tint")).toBe(color.mutedDim);
  act(() => group.click());
  const steps = [...container.querySelectorAll("button")].filter((item) =>
    item.textContent?.startsWith("Ran"),
  );
  const [ok, failed] = steps.slice(-2);
  expect(failed!.textContent).toMatch(/second-command ?failed$/u);
  expect(failed!.querySelector("[data-tint]")?.getAttribute("data-tint")).toBe(color.amber);
  expect(ok!.textContent).not.toContain("failed");
  expect(ok!.querySelector("[data-tint]")?.getAttribute("data-tint")).toBe(color.mutedDim);
  expect(container.innerHTML).not.toContain(color.red);
});

describe("a step the Home refused because its Device is asleep", () => {
  const refused = (code: string): ToolEntry =>
    recall(command, {
      id: `tool:a:${code}`,
      callId: `call-${code}`,
      state: "failed",
      isError: true,
      arguments: { computerId: "rnr_air", url: "https://example.com" },
      output: {
        text: JSON.stringify({ error: { code, message: "MacBook Air is asleep.", next: null } }),
      },
      tool: { namespace: "opensteer", name: "browser_use" },
    });

  it("says it couldn't reach the Device, under the step, from the Home's own code", () => {
    const { container, render } = setup(false);
    render([run, refused("computer_asleep")]);
    expect(container.textContent).toContain("Couldn’t reach a device: asleep");
  });

  it("says nothing of sleep for any other failure", () => {
    const { container, render } = setup(false);
    render([run, refused("computer_offline")]);
    expect(container.textContent).not.toContain("asleep");
  });

  // A closed group says so of each step refused, not only its first; opened, each says it
  // under its own row.
  it("says it under a closed group once for every step refused", () => {
    const { container, render } = setup(false);
    const again = recall(refused("computer_asleep"), { id: "tool:a:again", callId: "call-again" });
    render([run, refused("computer_asleep"), command, again]);
    const lines = (text: string) => text.split("Couldn’t reach a device: asleep").length - 1;
    expect(lines(container.textContent ?? "")).toBe(2);
  });
});

describe("answered questions", () => {
  const title = "Schedule a visit";
  const entry: AnsweredQuestionEntry = {
    createdAt: "2026-11-19T22:30:00.000Z",
    id: "request:visit",
    kind: "request",
    outcome: "Fulfilled · Answered",
    question: {
      outcome: "answered",
      detail: "Send maintenance a time.",
      answers: [{ prompt: "Which day?", answer: ["Friday"] }],
    },
    requestId: createId("request"),
    requestKind: "person.question",
    runId: null,
    title,
  };

  it.each([false, true])(
    "keeps the answer visible while toggling context (conversation=%s)",
    (conversation) => {
      const { container, render } = setup(conversation);
      render([entry]);
      const toggle = () => container.querySelector("button[aria-expanded]");
      expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
      expect(container.textContent).not.toContain("Which day?");
      expect(container.textContent).not.toContain("Send maintenance");
      expect(container.textContent).toContain("Friday");
      expect(
        container.querySelector('[data-symbol="checkmark.circle"]')?.getAttribute("data-tint"),
      ).toBe(color.green);
      press(container, title);
      render([entry]);
      expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
      expect(container.textContent).toMatch(/Send maintenance.*Which day.*You answered.*Friday/u);
      press(container, title);
      expect(container.textContent).not.toContain("Which day?");
      expect(container.textContent).toContain("Friday");
    },
  );

  it("shows a neutral dismissal with no redundant title or inactive toggle", () => {
    const { container, render } = setup();
    render([
      { ...entry, question: { outcome: "dismissed", answers: [{ prompt: title, answer: [] }] } },
    ]);
    expect(container.textContent?.split(title)).toHaveLength(2);
    expect(container.textContent).toContain("Dismissed");
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector('[data-symbol="stop.circle"]')?.getAttribute("data-tint")).toBe(
      color.muted,
    );
  });
});

describe("native transcript prose", () => {
  it("keeps finalized streamed prose outside row animations", () => {
    const { container, render } = setup();
    render([run, command, { ...note, id: "stream:a", streaming: true }]);
    const prose = () =>
      [...container.querySelectorAll("p")].find((p) => p.textContent === note.body)!;
    expect(prose().closest("[data-animated-view]")).toBeNull();
    render([run, command, note]);
    expect(prose().closest("[data-animated-view]")).toBeNull();
    expect(container.querySelector("[data-animated-view]")?.textContent).toContain("Ran a command");
  });

  it("treats a live reply missing its opening fence as an excerpt until its start arrives", () => {
    const { container, render } = setup();
    const text = "…Examples\n```ts\nfirst()\n```\nThen use\n```ts\nsecond()\n```";
    // On returning to a task, the live stream can start inside the first snippet.
    // Its closing fence would offer to copy "Then use" as part of the second.
    let live = { text: text.slice(text.indexOf("first()")), incomplete: true };
    const listeners = new Set<() => void>();
    const store = {
      get: (id: string) => (id === note.id ? live : undefined),
      subscribe(id: string, listener: () => void) {
        if (id === note.id) listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const snapshot = {};
    const hostClient = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      getThreadTranscript: () => undefined,
      getThreadItemText: () => store,
    } as unknown as HostClient;
    const scope = {
      focused: true,
      hostClient,
      onOpenSubagent: vi.fn(),
      onViewWork: vi.fn(),
      threadId: "thread",
    };
    render([run, { ...note, itemId: note.id, body: "", streaming: true }], {}, true, (row) => (
      <TaskScopeContext value={scope}>{row}</TaskScopeContext>
    ));
    expect(container.querySelector("p[data-excerpt]")?.textContent).toBe(`…${live.text}`);
    live = { text, incomplete: false };
    act(() => {
      for (const listener of listeners) listener();
    });
    expect(container.querySelector("p")?.textContent).toBe(text);
    expect(container.querySelector("p[data-excerpt]")).toBeNull();
    expect(container.querySelector('[aria-label="Copy reply"]')).toBeNull();
  });

  it("only copies the completed response, including after expanding all earlier work", () => {
    const { container, render } = setup();
    const updates = Array.from({ length: 35 }, (_, index) => ({
      ...note,
      id: "update-" + index,
      body: "Agent " + index + " finished.",
    }));
    const result: MessageEntry = {
      ...note,
      id: "result",
      body: "The first file.",
      attachments: [
        { type: "artifact", artifactId: "summary", mediaType: "text/plain", name: "summary.txt" },
      ],
    };
    const answer = { ...note, id: "report", body: "The complete report." };
    const copied = () =>
      Array.from(container.querySelectorAll('[aria-label="Copy reply"]'), (element) =>
        element.getAttribute("data-copy"),
      );
    render([run, ...updates, answer]);
    expect(copied()).toEqual([]);
    const done = { ...run, status: "completed" as const, replyMessageId: answer.id };
    render([done, ...updates, { ...answer, streaming: true }]);
    expect(copied()).toEqual([]);
    render([done, result, ...updates, answer]);
    expect(copied()).toEqual([answer.body]);
    expect(container.textContent).toContain(result.body);
    expect(container.textContent).not.toContain(updates[0]!.body);
    act(() => statusLine(container).click());
    expect(container.textContent).toContain(result.body);
    expect(container.textContent).not.toContain(updates[0]!.body);
    expect(copied()).toEqual([answer.body]);
    press(container, "Show earlier work");
    expect(container.textContent).toContain(updates[0]!.body);
    expect(copied()).toEqual([answer.body]);
  });

  it.each([
    ["a task", false],
    ["a conversation", true],
  ])(
    "names a visual by its message's words in %s, and never draws them",
    (_place, conversation) => {
      const { container, render } = setup(conversation);
      const message: MessageEntry = {
        ...note,
        direct: true,
        author: {
          kind: "agent",
          displayName: "Opensteer",
          threadId: createId("thread"),
          runId: createId("run"),
        },
        body: "Revenue by region",
        attachments: [
          {
            type: "artifact",
            artifactId: createId("attachment"),
            name: "Revenue by region.html",
            mediaType: visualMediaType,
            sizeBytes: 12,
          },
        ],
      };
      const mediaClient = (transcriptMediaAvailable: boolean) =>
        ({ getSnapshot: () => ({ transcriptMediaAvailable }) }) as unknown as HostClient;
      render([message], {}, true, (row) => (
        <TranscriptHostClientContext value={mediaClient(true)}>{row}</TranscriptHostClientContext>
      ));
      expect(
        container.querySelector("[data-attachments-title]")?.getAttribute("data-attachments-title"),
      ).toBe("Revenue by region");
      expect(container.textContent).not.toContain("Revenue by region");
      expect(container.querySelector('[data-copy="Revenue by region"]')).toBeNull();
      // Its words are gone from a conversation, but not what could be done by holding them.
      expect(container.querySelector("[data-message-more]") !== null).toBe(conversation);
      // When the Host cannot serve media, the message keeps its words beside the fallback file chip.
      render([message], {}, true, (row) => (
        <TranscriptHostClientContext value={mediaClient(false)}>{row}</TranscriptHostClientContext>
      ));
      expect(container.textContent).toContain("Revenue by region");
      render(
        [{ ...message, attachments: [{ ...message.attachments![0]!, mediaType: "text/csv" }] }],
        {},
        true,
        (row) => (
          <TranscriptHostClientContext value={mediaClient(true)}>{row}</TranscriptHostClientContext>
        ),
      );
      expect(container.textContent).toContain("Revenue by region");
    },
  );
  it("windows a long open trace and reveals its earlier rows", () => {
    const { container, render } = setup();
    const notes = Array.from({ length: 32 }, (_, i) => ({
      ...note,
      id: `note-${i}`,
      body: `Trace note ${i}.`,
    }));
    render([run, ...notes]);
    // Thirty items stand: the Thinking line the live turn ends on, and the latest notes.
    expect(container.querySelectorAll("p")).toHaveLength(29);
    expect(container.textContent).not.toContain("Trace note 2.");
    expect(container.textContent).toContain("Trace note 31.");
    expect(container.textContent).toMatch(/Thinking$/u);
    press(container, "Show earlier work");
    expect(container.querySelectorAll("p")).toHaveLength(32);
    expect(container.textContent).toContain("Trace note 0.");
    expect(container.textContent).not.toContain("earlier");
  });

  it("draws an incoming report in a task from its bounded excerpt until opened in place", () => {
    const update: MessageEntry = {
      ...note,
      id: "worker-report",
      messageKind: "input",
      policy: "report",
      author: {
        displayName: "Travel research",
        kind: "agent",
        runId: createId("run"),
        threadId: createId("thread"),
      },
      body: `Three flights fit. ${"Details and evidence. ".repeat(100)}FINAL SOURCE`,
    };
    const task = setup();
    task.render([update]);
    expect(task.container.textContent).toContain("Three flights fit.");
    expect(task.container.textContent).not.toContain("FINAL SOURCE");
    press(task.container, "Show more");
    expect(task.container.textContent).toContain("FINAL SOURCE");
    press(task.container, "Show less");
    expect(task.container.textContent).not.toContain("FINAL SOURCE");
  });

  it("shows the Run's reply as Opensteer's message and keeps what it did behind it", () => {
    const { container, render, onOpenActivity } = setup(true);
    const answer = { ...note, id: "final", body: "Here is the useful answer." };
    render([{ ...run, replyMessageId: answer.id, status: "completed" }, note, command, answer]);
    expect(container.textContent).toContain(answer.body);
    const prose = [...container.querySelectorAll("p")].find(
      (node) => node.textContent === answer.body,
    );
    const readingSurface = JSON.parse(prose!.parentElement!.dataset.style!);
    expect(readingSurface.backgroundColor).toBeUndefined();
    expect(readingSurface.borderWidth).toBeUndefined();
    expect(container.textContent).not.toContain(note.body);
    // The reply's menu is the only way in; nothing in the conversation opens in place.
    expect([...container.querySelectorAll("button")].map((item) => item.textContent)).toEqual([
      "Run details",
    ]);
    press(container, "Run details");
    expect(onOpenActivity).toHaveBeenCalledWith("turn:run:a");
    expect(container.textContent).not.toContain(note.body);
  });

  it.each(["interrupted", "failed"] as const)(
    "keeps ordinary Fork in the task reply menu after the Run is %s",
    (status) => {
      const { container, render } = setup();
      const fork = vi.fn();
      render([{ ...run, status }, note], {}, true, (row) => (
        <TaskHistoryContext value={{ fork, edit: vi.fn() }}>{row}</TaskHistoryContext>
      ));
      press(container, "Fork from here");
      expect(fork).toHaveBeenCalledWith(note.id, false);
    },
  );

  it("edits and forks from a person's own message in its held menu, with nothing under its words", () => {
    const viewer = createId("user");
    const { container, render } = setup(false, null, viewer);
    const history = { fork: vi.fn(), edit: vi.fn() };
    const own: MessageEntry = {
      ...note,
      author: { displayName: "Person", kind: "human", principalId: "person", userId: viewer },
      body: "Build it",
      id: "own",
      messageKind: "input",
      runId: null,
    };
    const app = { selection: { hostClient: null } };
    const client = {
      getSnapshot: () => app,
      subscribe: () => () => undefined,
    } as unknown as MobileClient;
    const draw = (entry: MessageEntry, value: typeof history | null = history) =>
      render([entry], {}, true, (row) => (
        <MobileClientProvider client={client}>
          <TaskHistoryContext value={value}>{row}</TaskHistoryContext>
        </MobileClientProvider>
      ));
    draw(own);
    const actions = () => [...container.querySelectorAll("button")];
    expect(actions().map(({ textContent }) => textContent)).toEqual([
      "Edit from here",
      "Fork from here",
    ]);
    expect(actions().every((action) => action.closest("menu"))).toBe(true);
    press(container, "Edit from here");
    expect(history.edit).toHaveBeenCalledExactlyOnceWith(own);
    press(container, "Fork from here");
    expect(history.fork).toHaveBeenCalledExactlyOnceWith(own.id);

    // Files alone have no words to hold, so the same menu stands under them.
    const files: MessageEntry = {
      ...own,
      attachments: [
        { type: "artifact", artifactId: "photo", mediaType: "image/png", name: "photo.png" },
      ],
      body: "",
    };
    draw(files);
    expect(container.querySelector("menu")).toBeNull();
    expect(container.querySelector('[data-message-more="own"]')?.textContent).toBe(
      "Edit from hereFork from here",
    );
    // A chat is neither edited nor copied.
    for (const entry of [own, files]) {
      draw(entry, null);
      expect(actions()).toEqual([]);
      expect(container.querySelector("[data-message-more]")).toBeNull();
    }
  });

  it("never shows what a failed Run wrote on the way as its answer", () => {
    const { container, render, onOpenActivity } = setup(true);
    render([
      {
        ...run,
        error: { code: "failed", message: "The page would not load", retryable: false },
        status: "failed",
        usage: runUsage,
      },
      note,
      command,
    ]);
    expect(container.textContent).toContain("The page would not load");
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).not.toContain("Show steps");
    // What it did on the way is still there to open, from the outcome's own menu.
    press(container, "Run details");
    expect(onOpenActivity).toHaveBeenCalledWith("turn:run:a");
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).not.toContain("1.6k in");
    expect(container.textContent).not.toContain("Execution details");
  });

  describe("the usage limit a Thread waits on", () => {
    const limited: RunEntry = {
      ...run,
      error: { code: "harness_usage_limit", message: "Limit reached.", retryable: true },
      status: "failed",
    };
    const model: UsageLimitRecoveryModel = {
      runId: "a",
      driverKind: "codex",
      chatGptKind: "personal",
      title: "ChatGPT usage limit reached",
      timing: "Resets Dec 21, 5:28 PM",
      detail: null,
      resetAt: "2026-12-21T22:28:00.000Z",
      resetPassed: false,
      canSchedule: true,
      scheduled: false,
      resuming: false,
      resumeActionLabel: "Resume at reset",
      holdsMessages: true,
    };
    const setThreadLimitRecovery = vi.fn(async () => ({}));
    const hostClient = Object.assign(new MockHostClient({ latencyMs: 0 }), {
      setThreadLimitRecovery,
    }) as unknown as HostClient;
    const signIn = vi.fn();
    const switchAccount = { title: "Codex 2", disabled: false, run: vi.fn(async () => undefined) };
    function draw(limit: Partial<ActiveUsageLimit> | null, conversation = false) {
      const screen = setup(conversation);
      screen.render([limited], {}, true, (row) => (
        <TranscriptHostClientContext value={hostClient}>
          <TaskScopeContext
            value={{
              focused: true,
              hostClient,
              onOpenSubagent: () => undefined,
              onViewWork: () => undefined,
              threadId: "thread-1",
            }}
          >
            <ActiveUsageLimitContext
              value={limit && { canRespond: true, model, signIn, switchAccount, ...limit }}
            >
              {row}
            </ActiveUsageLimitContext>
          </TaskScopeContext>
        </TranscriptHostClientContext>
      ));
      return screen.container;
    }
    const offered = (container: HTMLElement) =>
      [...container.querySelectorAll("button")]
        .map(({ textContent }) => textContent)
        .filter((label) => label !== "Run details");
    const tap = (container: HTMLElement, label: string) => act(async () => press(container, label));

    it.each([false, true])("says it in the turn it stopped (conversation: %s)", async (chat) => {
      setThreadLimitRecovery.mockClear();
      const container = draw({}, chat);
      expect(container.querySelector('[data-engine="codex"]')).not.toBeNull();
      expect(container.textContent).toContain("ChatGPT usage limit reachedResets Dec 21, 5:28 PM");
      expect(container.textContent).not.toContain("Sending again may work");
      // Switching the model is the composer's pill, and is not offered again here.
      expect(offered(container)).toEqual(["Resume at reset", "Manage usage", "Switch to Codex 2"]);
      await tap(container, "Resume at reset");
      expect(setThreadLimitRecovery).toHaveBeenCalledWith({
        threadId: "thread-1",
        runId: "a",
        resetAt: model.resetAt,
        autoResume: true,
      });
      await tap(container, "Manage usage");
      expect(Linking.openURL).toHaveBeenLastCalledWith(CHATGPT_USAGE_URL);
      await tap(container, "Switch to Codex 2");
      expect(switchAccount.run).toHaveBeenCalled();
    });

    it("offers nothing once a scheduled task goes on, and says under it what failed", async () => {
      const resuming = { scheduled: true, resuming: true, resumeActionLabel: null };
      const going = draw({ model: { ...model, ...resuming, timing: "Resuming…" } });
      expect(going.textContent).toContain("Resuming…");
      expect(offered(going)).toEqual([]);

      setThreadLimitRecovery.mockRejectedValueOnce(new Error("offline"));
      const container = draw({ switchAccount: null });
      await tap(container, "Resume at reset");
      expect(container.textContent).toMatch(/Couldn.t confirm this change/u);
    });

    it("copies a workspace's request, and leaves only that to a reader who can't answer", async () => {
      const container = draw({
        canRespond: false,
        model: { ...model, chatGptKind: "workspace", detail: "Ask your workspace admin." },
      });
      expect(offered(container)).toEqual(["Copy request for admin"]);
      await tap(container, "Copy request for admin");
      expect(copied).toHaveBeenCalledWith(CHATGPT_WORKSPACE_ADMIN_REQUEST);
      expect(container.textContent).toContain("Request copied. Send it to your workspace admin.");
      expect(offered(container)).toEqual(["Copy again"]);
    });

    it("keeps one the Thread has gone on from as a line with nothing to press", () => {
      for (const limit of [null, { model: { ...model, runId: "later" } }]) {
        const container = draw(limit);
        expect(container.textContent).toContain("Usage limit reached");
        expect(container.textContent).not.toContain("ChatGPT");
        expect(offered(container)).toEqual([]);
      }
    });
  });

  it("keeps the address in a past disk failure and links to settings only for the current cloud failure", async () => {
    const endedAt = "2026-08-16T10:01:00.000Z";
    const message = `The computer's disk was full when this ran. If your agent can still answer, ask it what takes up the space. Otherwise write to us: ${supportEmail}. We answer as soon as we can.`;
    const code = "cloud_computer_disk_full";
    const client = new MockHostClient({ latencyMs: 0 });
    const base = client.getSnapshot();
    const thread = base.threads[0]!;
    const snapshot = (
      homeKind: "mac" | "cloud-computer",
      latestRunCompletedAt: string | null = endedAt,
    ) => ({
      ...base,
      identityConfig: { ...base.identityConfig!, homeKind },
      threads: [
        { ...thread, latestRunCompletedAt, latestRunStatus: "failed" as const, failureCode: code },
      ],
    });
    const state = vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot("cloud-computer"));
    const screen = setup();
    const { container } = screen;
    const show = (reason: string, text: string, target = screen) =>
      target.render(
        [
          {
            ...run,
            endedAt,
            status: "failed",
            error: { code: reason, message: text, ownerMessage: text, retryable: false },
          },
        ],
        {},
        true,
        (row) => (
          <TranscriptHostClientContext value={client}>
            <TaskScopeContext
              value={{
                focused: true,
                hostClient: client,
                threadId: thread.id,
                onOpenSubagent: () => undefined,
                onViewWork: () => undefined,
              }}
            >
              {row}
            </TaskScopeContext>
          </TranscriptHostClientContext>
        ),
      );
    show("runner_execution_error", "This computer's disk is full. Free some space on it.");
    expect(container.textContent).toContain("Free some space on it.");
    expect(container.textContent).not.toContain("Email support");
    show(code, "Write to somebody@example.test.");
    expect(container.textContent).not.toContain("Email support");
    show(code, message);
    expect(container.textContent).toContain(message);
    expect(container.textContent).not.toMatch(/disk is full|try again|sending again/iu);
    await act(async () => press(container, "Email support"));
    expect(Linking.openURL).toHaveBeenLastCalledWith(`mailto:${supportEmail}`);
    await act(async () => press(container, "Cloud Computer settings"));
    expect(openSettings).toHaveBeenCalledWith("CloudComputer");
    vi.mocked(Linking.openURL).mockRejectedValueOnce(new Error("No mail app"));
    await act(async () => press(container, "Email support"));
    expect(container.textContent).toContain("Copy the address above to write to us.");
    for (const current of [
      snapshot("mac"),
      snapshot("cloud-computer", "2026-08-16T10:06:00.000Z"),
    ]) {
      state.mockReturnValue(current);
      const history = setup();
      show(code, message, history);
      expect(history.container.textContent).toContain("disk was full");
      expect(history.container.textContent).toContain("Email support");
      expect(history.container.textContent).not.toContain("Cloud Computer settings");
    }
    client.dispose();
  });

  it("says stopping could not be confirmed instead of failed when termination is unproven", () => {
    const unproven: RunEntry = {
      ...run,
      error: {
        code: "execution_termination_unproven",
        message: "The Runner could not verify that all Run processes stopped.",
        retryable: false,
      },
      status: "failed",
    };
    for (const conversation of [false, true]) {
      const { container, render } = setup(conversation);
      render([unproven]);
      expect(container.textContent).not.toContain("This run failed");
      expect(container.textContent).not.toContain("Opensteer couldn’t finish");
      expect(container.textContent).toContain("Couldn’t confirm this stopped");
      expect(container.textContent).toContain("may still be running on that device");
    }
  });

  it("shows Opensteer typing while it answers, with nothing under it to press", () => {
    const { container, render } = setup(true);
    render([run, note, { ...command, completedAt: null, state: "running" }]);
    // Typing is what Opensteer is doing, never a control, and nothing stands under it.
    const typing = container.querySelector('[aria-label="Opensteer is replying"]');
    expect(typing).not.toBeNull();
    expect(typing?.closest("button")).toBeNull();
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).not.toContain("Show steps");
  });

  it("says the AI account is getting ready where typing would stand, and types for an ordinary start", () => {
    const queued: RunEntry = { ...run, status: "queued" };
    const startHold = "Codex 2 is getting ready";
    const typing = (container: HTMLElement) =>
      container.querySelector('[aria-label="Opensteer is replying"]');
    const conversation = setup(true);
    conversation.render([queued], { startHold });
    expect(conversation.container.textContent).toBe(startHold);
    expect(typing(conversation.container)).toBeNull();
    conversation.render([queued]);
    expect(typing(conversation.container)).not.toBeNull();
    expect(conversation.container.textContent).not.toContain(startHold);

    const work = setup();
    work.render([queued], { startHold });
    expect(work.container.textContent).toContain(startHold);
    work.render([queued]);
    expect(work.container.textContent).toContain("Starting");
  });

  it("keeps a plain answer a message: nothing to open and no usage, while written or after", () => {
    const { container, render } = setup(true);
    const answer = { ...note, id: "final", body: "Here is the useful answer." };
    const writing = { ...answer, body: "Here is the", id: "stream:a", streaming: true };
    for (const written of [writing, answer]) {
      render([{ ...run, usage: runUsage }, written]);
      expect(container.querySelector('[aria-label="Opensteer is replying"]')).not.toBeNull();
      expect(container.querySelectorAll("button")).toHaveLength(0);
      expect(container.textContent).not.toContain("Here is the");
    }
    render([{ ...run, replyMessageId: answer.id, status: "completed", usage: runUsage }, answer]);
    expect(container.textContent).toContain(answer.body);
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.textContent).not.toContain("1.6k in");
    expect(container.textContent).not.toContain("Execution details");
  });

  it("keeps a reply's steps out of the conversation while it is written and after", () => {
    const { container, render, onOpenActivity } = setup(true);
    const answer = { ...note, id: "final", body: "Here is the useful answer." };
    const live = { ...run, usage: runUsage };
    render([live, note, command, { ...answer, id: "stream:a", streaming: true }]);
    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).not.toContain(answer.body);

    render([{ ...live, replyMessageId: answer.id, status: "completed" }, note, command, answer]);
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent?.split(answer.body)).toHaveLength(2);
    press(container, "Run details");
    expect(onOpenActivity).toHaveBeenCalledWith("turn:run:a");
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).not.toContain("1.6k in");
    expect(container.textContent).not.toContain("Execution details");
  });

  it("ends a work transcript's finished turn at its work, with no token counts", () => {
    const { container, render } = setup();
    render([{ ...run, status: "completed", usage: runUsage }, command]);
    expect(container.textContent).not.toContain("1.6k in");
    expect(container.textContent).not.toContain("Execution details");

    const answer = { ...note, id: "final", body: "Here is the useful answer." };
    render([{ ...run, replyMessageId: answer.id, status: "completed" }, answer]);
    expect(container.textContent).toContain(answer.body);
    expect(container.querySelector('[aria-label="Agent status"]')).toBeNull();
  });

  it("shows a live task's notes and steps in order, then folds to its last word", () => {
    const { container, render, onOpenStep } = setup();
    const answer = { ...note, id: "answer", body: "The final answer." };
    render([run, note, command, answer]);
    expect(statusLine(container).getAttribute("aria-expanded")).toBe("true");
    const text = container.textContent!;
    expect(text.indexOf(note.body)).toBeLessThan(text.indexOf("Ran a command"));
    expect(text.indexOf("Ran a command")).toBeLessThan(text.indexOf(answer.body));
    const message = container.querySelectorAll("p")[1];
    render([{ ...run, status: "completed" }, note, command, answer]);
    expect(statusLine(container).getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).not.toContain("Ran a command");
    expect(container.querySelector("p")).toBe(message);
    act(() => statusLine(container).click());
    expect(container.textContent).toContain(note.body);
    press(container, "Ran a command");
    expect(onOpenStep).toHaveBeenCalledWith(command.id);
  });

  // Failure mode: every narration line in an open trace carries its own "•••",
  // so stray glyphs stand in the middle of the work instead of under the reply.
  it("puts message actions under the finished turn's last word only", () => {
    const { container, render } = setup();
    const answer = { ...note, id: "answer", body: "The final answer." };
    const actions = () =>
      [...container.querySelectorAll("[data-message-more]")].map((node) =>
        node.getAttribute("data-message-more"),
      );
    render([run, note, command, answer]);
    expect(container.textContent).toContain(note.body);
    expect(actions()).toEqual([]);
    render([{ ...run, status: "completed" }, note, command, answer]);
    expect(actions()).toEqual([answer.id]);
    act(() => statusLine(container).click());
    expect(container.textContent).toContain(note.body);
    expect(actions()).toEqual([answer.id]);
  });

  it.each([true, false])(
    "keeps the reader's explicit open=%s choice when a task settles",
    (open) => {
      const { container, render } = setup();
      const entries = [note, command, { ...note, id: "answer", body: "Answer." }];
      render([run, ...entries]);
      act(() => statusLine(container).click());
      if (open) act(() => statusLine(container).click());
      expect(statusLine(container).getAttribute("aria-expanded")).toBe(String(open));
      render([{ ...run, status: "completed" }, ...entries]);
      expect(statusLine(container).getAttribute("aria-expanded")).toBe(String(open));
      expect(container.textContent?.includes(note.body)).toBe(open);
      expect(container.textContent?.includes("Ran a command")).toBe(open);
    },
  );

  it("keeps the status above the reply as tools arrive and the run ends", () => {
    const { container, render } = setup();
    render([run, thought, note]);
    const message = container.querySelector("p");
    const status = statusLine(container);
    const next = { ...thought, id: "reasoning:a:2", text: "A new independent thought." };
    render([run, thought, note, command, next]);
    expect(container.querySelector("p")).toBe(message);
    expect(statusLine(container)).toBe(status);
    const answer = { ...note, id: "final-answer", body: "Final answer after the work." };
    render([
      { ...run, status: "completed", replyMessageId: answer.id },
      thought,
      note,
      command,
      next,
      answer,
    ]);
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).toContain(answer.body);
    expect(statusLine(container)).toBe(status);
    expect(status.textContent).toBe("Worked for 2s");
    const text = container.textContent!;
    expect(text.indexOf("Worked")).toBeLessThan(text.indexOf(answer.body));
  });

  it("keeps the status in place through writing, waiting and stopping, then opens steps above the answer", () => {
    const { container, render } = setup();
    const answer = {
      ...note,
      id: "final-answer",
      body: "The answer is arriving.",
      streaming: true,
    };
    render([run, command, note, answer]);
    const status = statusLine(container);
    const message = container.querySelectorAll("p")[1];
    const phases: readonly [RunEntry, string][] = [
      [run, "Working ·"],
      // Between attempts it says so; once the next runs, it works and ticks like any other.
      [{ ...run, status: "starting", attempt: 2 }, "Restarting"],
      [{ ...run, attempt: 2 }, "Working ·"],
      [{ ...run, status: "waiting" }, "Waiting for you"],
      [{ ...run, stopping: true }, "Stopping"],
    ];
    for (const [phase, label] of phases) {
      render([phase, command, note, answer]);
      expect(container.querySelectorAll("p")[1]).toBe(message);
      expect(statusLine(container)).toBe(status);
      expect(status.textContent).toContain(label);
    }

    // The same status line now opens the folded steps above the answer.
    const answered = [
      { ...run, attempt: 2, replyMessageId: answer.id, status: "completed" } satisfies RunEntry,
      command,
      note,
      { ...answer, streaming: false },
    ];
    render(answered);
    expect(statusLine(container)).toBe(status);
    expect(status.textContent).toBe("Worked for 2s");
    // A restarted Run says nothing after its reply: the steer or resume note said it in place.
    expect(container.textContent).not.toContain("Restart");
    expect(status.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(container.querySelector("p")).toBe(message);
    expect(container.textContent).not.toContain("Ran a command");

    act(() => status.click());
    expect(status.getAttribute("aria-expanded")).toBe("true");
    const text = container.textContent!;
    expect(text.indexOf("Worked")).toBeLessThan(text.indexOf("Ran a command"));
    expect(text.indexOf("Ran a command")).toBeLessThan(text.indexOf(note.body));
    expect(text.indexOf(note.body)).toBeLessThan(text.indexOf(answer.body));
    expect(container.querySelectorAll("p")[1]).toBe(message);
    expect(container.querySelectorAll("[data-message-more]")).toHaveLength(1);
    expect(container.querySelector("[data-message-more]")?.getAttribute("data-message-more")).toBe(
      answer.id,
    );
    // The reader's choice holds while the Thread moves on around it.
    render(answered.map((entry) => ({ ...entry })));
    expect(statusLine(container).getAttribute("aria-expanded")).toBe("true");
    act(() => statusLine(container).click());
    expect(container.textContent).not.toContain("Ran a command");
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).toContain(answer.body);

    // A turn that failed or stopped says so below its words; its steps stay one tap away.
    const ended: readonly [RunEntry, string][] = [
      [
        {
          ...run,
          error: { code: "failed", message: "The page would not load", retryable: false },
          status: "failed",
        },
        "The page would not load",
      ],
      [{ ...run, status: "interrupted" }, "This run stopped."],
    ];
    for (const [outcome, said] of ended) {
      render([outcome, command, note]);
      expect(container.textContent).toContain(said);
      expect(container.textContent).toContain(note.body);
      expect(statusLine(container).textContent).toMatch(/^Worked/u);
      expect(container.textContent!.indexOf(note.body)).toBeLessThan(
        container.textContent!.indexOf(said),
      );
    }
  });
});

/** The task's one disclosure opens and closes its steps. */
function statusLine(container: HTMLElement): HTMLElement {
  const line = container.querySelector("button");
  if (!line) throw new Error("No status line");
  return line;
}

// Ways an old delegation's line can fail: it opens the conversation that
// handed the work out instead of the one that did it, where the task, its
// result and the pages it used are; or a failure reads like a finish.
describe("a turn's subagents", () => {
  const threadId = createId("thread");
  const node = (title: string, minute: number, patch: Partial<NodeEntry> = {}): NodeEntry => {
    const nodeId = createId("executionNode");
    return {
      id: `node:${nodeId}`,
      kind: "node",
      nodeKind: "subagent",
      nodeId,
      title,
      runId: "a",
      status: "running",
      createdAt: `2026-08-16T10:0${minute}:00.000Z`,
      completedAt: null,
      model: null,
      effort: null,
      originCallId: null,
      parentNodeId: null,
      phaseIndex: null,
      phases: [],
      prompt: `Please ${title.toLowerCase()}.`,
      result: null,
      progress: null,
      ...patch,
    };
  };

  /** A pane's row over a Host whose transcript is the entries drawn. */
  async function pane(placement?: { text: string }) {
    const loaded = new MockHostClient({ latencyMs: 0, subagents: "absent" });
    await loaded.load();
    let current: TranscriptFixtureSnapshot = { ...loaded.getSnapshot(), connection: "connected" };
    loaded.dispose();
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    // The drawn entries are the thread's transcript, as the real client holds them.
    const hostClient = {
      ...scopedTranscriptFixture(() => current, subscribe),
      getSnapshot: () => current,
      getThreadItemText: () =>
        placement
          ? {
              get: (id: string) => (id === run.id ? placement : undefined),
              subscribe: () => () => {},
            }
          : undefined,
      subscribe,
    } as unknown as HostClient;
    const onOpenSubagent = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const memory = new Map<string, boolean>();
    return {
      container,
      onOpenSubagent,
      draw(entries: TranscriptEntry[]) {
        current = { ...current, transcripts: { ...current.transcripts, [threadId]: entries } };
        const [group] = groupTranscriptEntries(entries);
        act(() => {
          for (const listener of listeners) listener();
          root.render(
            <TaskScopeContext
              value={{
                focused: true,
                hostClient,
                onOpenSubagent,
                onViewWork: () => undefined,
                threadId,
              }}
            >
              <AgentMemoryContext value={memory}>
                <PaneRow
                  group={group!}
                  highlightRequestId={null}
                  onOpenStep={() => undefined}
                  onOpenThread={() => undefined}
                  spacingTop={0}
                  viewerUserId={null}
                />
              </AgentMemoryContext>
            </TaskScopeContext>,
          );
        });
      },
    };
  }

  it("attributes another agent's replies and keeps local and platform replies unbranded", async () => {
    const { container, draw } = await pane();
    const author = {
      kind: "agent" as const,
      displayName: "Architecture",
      threadId,
      runId: createId("run"),
    };
    for (const delivery of [{ direct: true }, {}] as const) {
      for (const current of [note.author, author]) {
        draw([{ ...note, author: current, ...delivery }]);
        expect(container.textContent).toBe(note.body);
        expect(container.querySelector("[data-chat-orb]")).toBeNull();
      }
      draw([{ ...note, author: { ...author, threadId: createId("thread") }, ...delivery }]);
      expect(container.textContent).toBe("Architecture" + note.body);
      expect(container.querySelector("[data-chat-orb]")).toBeNull();
    }
  });

  const cards = (container: HTMLElement) =>
    [...container.querySelectorAll("button[aria-label]")]
      .map((button) => button.getAttribute("aria-label")!)
      .filter((label) => label.startsWith("Subagent "))
      .map((label) => label.slice("Subagent ".length).split(",")[0]);

  // Failure: adjacent subagents read as loose cards, one started later joins a
  // group a step stands between, a live one disappears into the folded turn or
  // vanishes the moment it finishes, or opening the fold draws a card twice.
  it("stand where they started, grouped while adjacent, and keep a live one outside the fold", async () => {
    const { container, draw, onOpenSubagent } = await pane();
    const mapper = node("Map the parser", 1);
    const reader = node("Read the protocol", 2, {
      completedAt: "2026-08-16T10:03:00.000Z",
      result: "Read it.",
      status: "completed",
    });
    const tests = node("Check the tests", 4);
    const answer = { ...note, id: "answer", body: "The final answer." };
    draw([run, note, mapper, reader, command, tests]);
    const head = container.querySelector('button[aria-label^="2 subagents"]')!;
    expect(head.getAttribute("aria-label")).toBe(
      "2 subagents: 1 working, 1 finished. Hide subagents",
    );
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(cards(container)).toEqual(["Map the parser", "Read the protocol", "Check the tests"]);
    const text = container.textContent!;
    // The rows, after the status line that names what is under way.
    const step = text.lastIndexOf("Ran a command");
    expect(text.lastIndexOf("Read the protocol")).toBeLessThan(step);
    expect(step).toBeLessThan(text.lastIndexOf("Check the tests"));
    press(
      container,
      container
        .querySelector('button[aria-label^="Subagent Check the tests,"]')!
        .getAttribute("aria-label")!,
    );
    expect(onOpenSubagent).toHaveBeenCalledWith(threadId, tests.nodeId);

    const done = (entry: NodeEntry): NodeEntry => ({
      ...entry,
      completedAt: "2026-08-16T10:09:00.000Z",
      status: "completed",
    });
    const ended = { ...run, endedAt: "2026-08-16T10:08:00.000Z", status: "completed" as const };
    const announce = vi.mocked(AccessibilityInfo.announceForAccessibility);
    announce.mockClear();
    draw([ended, note, done(mapper), reader, command, tests, answer]);
    expect(announce.mock.calls).toEqual([["Map the parser finished"]]);
    expect(statusLine(container).getAttribute("aria-expanded")).toBe("false");
    expect(statusLine(container).textContent).toContain("· 3 subagents");
    expect(cards(container)).toEqual(["Check the tests"]);

    draw([ended, note, done(mapper), reader, command, done(tests), answer]);
    expect(cards(container)).toEqual(["Check the tests"]);

    act(() => statusLine(container).click());
    expect(cards(container)).toEqual(["Check the tests"]);
    act(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label^="2 subagents"]')!.click(),
    );
    expect(cards(container)).toEqual(["Map the parser", "Read the protocol", "Check the tests"]);
  });
});

describe("a turn whose work folds into several stretches", () => {
  async function opened() {
    const work = await foldedWorkFixture();
    const { container, render } = setup();
    const draw = () =>
      render(work.source.getSnapshot().entries.slice(), {}, true, (row) => (
        <TaskScopeContext
          value={{
            focused: true,
            hostClient: work.client,
            onOpenSubagent: () => undefined,
            onViewWork: () => undefined,
            threadId: work.threadId,
          }}
        >
          {row}
        </TaskScopeContext>
      ));
    draw();
    const release = work.source.subscribe(draw);
    await act(async () => statusLine(container).click());
    const dispose = () => {
      release();
      work.dispose();
    };
    return { ...work, container, dispose };
  }

  it("reads each stretch once, and again only the one that failed when asked to retry", async () => {
    const { anchorIds, container, dispose, landed, reads } = await opened();
    const answer = async (index: number) => {
      await act(async () => reads[index]!.answer());
      expect(landed(index)).toBe(true);
    };
    try {
      expect(reads.map(({ anchorId }) => anchorId)).toEqual(anchorIds);
      await answer(0);
      expect(reads).toHaveLength(3);
      expect(container.textContent).toContain("Loading steps…");
      await act(async () => reads[1]!.fail());
      expect(container.textContent).toContain("Couldn’t load steps");
      await act(async () => press(container, "Tap to retry"));
      expect(reads.map(({ anchorId }) => anchorId)).toEqual([...anchorIds, anchorIds[1]]);
      await answer(2);
      expect(container.textContent).toContain("Loading steps…");
      await answer(3);
      expect(reads).toHaveLength(4);
      expect(container.textContent).not.toContain("Loading steps…");
      expect(container.textContent).not.toContain("Couldn’t load steps");
    } finally {
      await act(async () => dispose());
    }
  });
});

describe("a delegation's line", () => {
  it("opens exactly the delegated conversation, in the words a task's line uses", () => {
    const { container, render, onOpenThread } = setup();
    const delegation: DelegationEntry = {
      id: "delegation:one",
      kind: "delegation",
      childRunId: "run-child",
      childThread: { id: "thread-child", title: "Research" },
      createdAt: run.createdAt,
      delegationId: "one",
      delivery: { resultMessageId: createId("message"), status: "delivered" },
      failure: null,
      outcome: "completed",
      resultPreview: null,
      runId: run.runId,
      taskPreview: "Investigate",
    };
    render([delegation]);
    const line = () => container.querySelector('[aria-label^="Research, "]')!;
    expect(line().getAttribute("aria-label")).toBe("Research, Finished");
    expect(container.textContent).toBe("ResearchFinished");
    act(() => (line() as HTMLElement).click());
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith("thread-child");

    render([{ ...delegation, outcome: "failed", resultPreview: "Could not finish." }]);
    expect(line().getAttribute("aria-label")).toBe("Research, Couldn’t finish");
    act(() => (line() as HTMLElement).click());
    expect(onOpenThread).toHaveBeenCalledTimes(2);
    expect(onOpenThread).toHaveBeenLastCalledWith("thread-child");
  });
});

describe("a Computer use row", () => {
  const slack = (state: "running" | "settled"): TranscriptEntry[] => [
    { ...run, status: state === "running" ? "running" : "completed" },
    ...mockComputerUseTurn({ agent: note.author, runId: run.runId ?? "a", state }),
  ];

  // Each Computer use step is a step row like any other, saying where it happened;
  // the stretch's sentence names the app and the computer once.
  it("draws one stretch of Computer use as a group naming the app, each step a row of its own", () => {
    const { container, render, onOpenStep } = setup();
    render(slack("settled"));
    expect(statusLine(container).textContent).toBe("Worked for 1m 27s");
    act(() => statusLine(container).click());
    const group = [...container.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("used Slack on Alex's MacBook Pro"),
    )!;
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(group.textContent).toMatch(/2 failed$/u);
    expect(group.querySelector('[data-symbol="laptopcomputer"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Clicked");

    act(() => group.click());
    expect(group.getAttribute("aria-expanded")).toBe("true");
    const steps = [...container.querySelectorAll("button")].filter(
      (item) => item !== group && item.getAttribute("aria-expanded") === null,
    );
    expect(steps.length).toBeGreaterThan(10);
    expect(
      steps.filter((step) => step.textContent?.includes("Slack on Alex's MacBook Pro")).length,
    ).toBeGreaterThan(5);
    const text = container.textContent ?? "";
    expect(text).toContain('Clicked "Opensteer 2", then waited 2000 ms');
    expect(text).not.toContain("Integration call");
    for (const reference of mockComputerUseToolRefs) expect(text).not.toContain(reference);
    // A step that stopped and looked again is not a failure.
    const stop = steps.find((item) =>
      item.textContent?.includes("Stopped. Another window of this app came to the front."),
    )!;
    // Its row says what happened, with its own glyph in the trace's dim ink: no amber, no "failed".
    expect(stop.textContent).toBe(
      "Stopped. Another window of this app came to the front. Slack on Alex's MacBook Pro",
    );
    expect(stop.querySelector("[data-symbol]")?.getAttribute("data-symbol")).toBe("laptopcomputer");
    expect(stop.querySelector("[data-tint]")?.getAttribute("data-tint")).toBe(color.mutedDim);
    act(() => stop.click());
    expect(onOpenStep).toHaveBeenCalledWith(`tool:${run.runId}:call_cu_7`);
  });
});

it("quiet Chat keeps only automatic replies and lets silent human work open Activity", () => {
  const { container, render, onOpenActivity, onOpenThread } = setup(true);
  const author = {
    kind: "agent" as const,
    displayName: "Research",
    threadId: createId("thread"),
    runId: createId("run"),
  };
  // Whether a silent automatic turn has a row is the shared model's
  // (`conversationRows`); a failed one says so.
  render([
    {
      ...run,
      startedBy: author,
      status: "failed",
      error: { code: "failed", message: "Could not relay", retryable: false },
    },
  ]);
  expect(container.textContent).toContain("Could not relay");
  render([{ ...run, startedBy: author, status: "completed" }]);
  expect(container.textContent).not.toContain("Worked");
  render([{ ...run, startedBy: author, replyMessageId: note.id, status: "completed" }, note]);
  expect(container.textContent).toContain(note.body);
  press(container, "Research");
  expect(onOpenThread).toHaveBeenCalledWith(author.threadId);
  render([
    {
      ...run,
      status: "completed",
      startedAt: run.createdAt,
      endedAt: new Date(Date.parse(run.createdAt) + 120_000).toISOString(),
    },
  ]);
  press(container, "Worked for 2m");
  expect(onOpenActivity).toHaveBeenCalled();
  const human = { kind: "human" as const, displayName: "You", principalId: "person" };
  render([
    {
      ...run,
      personWaiting: true,
      startedBy: human,
      status: "failed",
      error: { code: "failed", message: "Could not finish", retryable: false },
    },
  ]);
  expect(container.textContent).toContain("Could not finish");
  render([{ ...run, personWaiting: true, startedBy: human, status: "interrupted" }]);
  expect(container.textContent).toContain("Stopped.");
  const task = setup();
  task.render([
    {
      ...run,
      status: "completed",
      startedAt: run.createdAt,
      endedAt: new Date(Date.parse(run.createdAt) + 120_000).toISOString(),
    },
  ]);
  expect(task.container.textContent).toContain("Worked for 2m");
});

it("renders a direct message as an assistant message in its own row", () => {
  const view = setup();
  view.render([{ ...note, id: "notice", direct: true, body: "Milestone passed." }]);
  expect(view.container.textContent).toContain("Milestone passed.");
});

describe("native page rail", () => {
  function fixture() {
    const client = new MockHostClient({ latencyMs: 0 });
    const tab = placeList(client.getSnapshot()).find((place) => place.kind === "page")!;
    const threadId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000001");
    const browserUses = [
      {
        sessionId: "session",
        runId: run.runId!,
        threadId,
        tabId: tab.key,
        firstUsedAt: run.createdAt,
        lastUsedAt: run.createdAt,
      },
    ];
    const stop: PlaceEntry = {
      kind: "place",
      id: "stop",
      createdAt: run.createdAt,
      runId: run.runId!,
      title: "Recorded page",
      site: "https://recorded.example",
      tabId: tab.key,
    };
    vi.spyOn(client, "getSnapshot").mockReturnValue({ ...client.getSnapshot(), browserUses });
    const open = vi.fn();
    const list = vi.fn();
    return {
      client,
      tab,
      stop,
      list,
      open,
      surfaces: { hostClient: client, list, open, threadId },
    };
  }
  it("presses the exact destination, and names an ended page without opening it", async () => {
    const f = fixture();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const draw = () =>
      act(() =>
        root.render(
          <TranscriptSurfacesContext value={f.surfaces}>
            <TracePlace entry={f.stop} />
            <TracePlace entry={{ ...f.stop, id: "newest" }} />
          </TranscriptSurfacesContext>,
        ),
      );
    try {
      draw();
      const stops = container.querySelectorAll("button");
      expect(stops).toHaveLength(2);
      expect(stops[1]!.textContent).toContain(f.tab.title);
      act(() => stops[1]!.click());
      expect(f.open).toHaveBeenCalledExactlyOnceWith({ kind: "tab", tabId: f.tab.key });
      await act(async () => void (await f.client.closeTabs([f.tab.key])));
      expect(container.querySelectorAll("button")).toHaveLength(0);
      expect(container.querySelector('[aria-label$=", closed"]')).not.toBeNull();
      expect(f.open).toHaveBeenCalledTimes(1);
    } finally {
      f.client.dispose();
    }
  });
  // The trace has two live marks, and a page is neither: no dot says the agent is there.
  it("never marks a page in the trace as where the agent is acting", () => {
    const f = fixture();
    try {
      const view = setup(false, f.surfaces);
      view.render([run, f.stop]);
      expect(view.container.innerHTML).not.toContain("agent working");
      press(view.container, "Thinking");
      const page = view.container.querySelector(`[aria-label^="${f.tab.title}"]`);
      expect(page).not.toBeNull();
      expect(view.container.innerHTML).not.toContain("agent working");
      view.render([{ ...run, status: "completed" }, f.stop]);
      press(view.container, "Worked");
      expect(view.container.querySelector(`[aria-label^="${f.tab.title}"]`)).not.toBeNull();
      expect(view.container.innerHTML).not.toContain("agent working");
    } finally {
      f.client.dispose();
    }
  });
  // Failure mode: the pages a reply used land under its actions, so the turn ends
  // on a second row of controls instead of on the reply's own copy and menu.
  it("ends a finished reply in one row: its actions, then what it used", () => {
    const f = fixture();
    try {
      const view = setup(false, f.surfaces);
      view.render([{ ...run, status: "completed", replyMessageId: note.id }, command, note]);
      const chip = view.container.querySelector(`button[aria-label^="${f.tab.title}"]`)!;
      const actions = view.container.querySelector(`[data-message-more="${note.id}"]`)!;
      expect(chip).not.toBeNull();
      expect(view.container.textContent).toContain(note.body);
      expect(actions.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      // The same row holds both, apart from the words: the chip's line is the actions' line.
      let row = actions.parentElement!;
      while (!row.contains(chip)) row = row.parentElement!;
      expect(row.textContent).not.toContain(note.body);
    } finally {
      f.client.dispose();
    }
  });

  // Failure mode: a reply that used several pages ends on rows of links beside its actions.
  it("opens the one page a reply used, and counts and lists several from one pill", () => {
    const f = fixture();
    try {
      const view = setup(false, f.surfaces);
      const settled = { ...run, status: "completed" as const, replyMessageId: note.id };
      view.render([settled, command, note]);
      press(view.container, f.tab.title);
      expect(f.open).toHaveBeenCalledExactlyOnceWith({ kind: "tab", tabId: f.tab.key });
      const gone = { ...f.stop, id: "gone", tabId: TabIdSchema.parse("tab-gone") };
      view.render([settled, gone, command, note]);
      press(view.container, "2 pages used");
      expect(f.open).toHaveBeenCalledOnce();
      expect(f.list).toHaveBeenCalledOnce();
      expect(
        f.list.mock.calls[0]![0].map((place: NamedPlace) => [place.title, place.destination]),
      ).toEqual([
        [f.tab.title, { kind: "tab", tabId: f.tab.key }],
        ["Recorded page", null],
      ]);
    } finally {
      f.client.dispose();
    }
  });

  it.each([false, true])(
    "keeps chips out of working replies until settled (Chat: %s)",
    (conversation) => {
      const f = fixture();
      try {
        const view = setup(conversation, f.surfaces);
        view.render([run, command, note]);
        expect(view.container.querySelector(`button[aria-label^="${f.tab.title}"]`)).toBeNull();
        view.render([{ ...run, status: "completed", replyMessageId: note.id }, command, note]);
        expect(view.container.querySelector(`button[aria-label^="${f.tab.title}"]`)).not.toBeNull();
      } finally {
        f.client.dispose();
      }
    },
  );
});

it("keeps the Android WebView mounted when load completion arrives before readiness", async () => {
  const client = new MockHostClient();
  const url = "https://host.test/v1/plugin-pages/plg_linear/dark/token/";
  vi.spyOn(client, "viewPluginPage").mockResolvedValue({ title: "Linear", url });
  const container = document.createElement("div");
  const root = createRoot(container);
  appWebView.platform = "android";
  appWebView.injectJavaScript.mockClear();
  try {
    await act(async () => root.render(<AppFrame client={client} pluginId="plg_linear" />));
    const frame = appWebView.props!;
    const load = () => frame.onLoad!({} as Parameters<NonNullable<WebViewProps["onLoad"]>>[0]);
    const report = (type: string) =>
      frame.onMessage!({
        nativeEvent: { data: JSON.stringify({ type }) },
      } as Parameters<NonNullable<WebViewProps["onMessage"]>>[0]);

    await act(load);
    expect(appWebView.injectJavaScript).toHaveBeenCalledOnce();
    expect(container.querySelector("[data-app-webview]")?.getAttribute("data-uri")).toBe(url);
    await act(() => report("opensteer-app:ready"));
    expect(container.querySelector("[data-app-webview]")).not.toBeNull();

    await act(() =>
      frame.onLoadStart!({} as Parameters<NonNullable<WebViewProps["onLoadStart"]>>[0]),
    );
    await act(load);
    await act(() => report("opensteer-app:unprepared"));
    expect(container.textContent).toContain("Could not load this app");
    expect(container.querySelector("[data-app-webview]")).toBeNull();
  } finally {
    act(() => root.unmount());
    appWebView.platform = "ios";
    client.dispose();
  }
});

it("renders published plugin pages in isolated native WebViews, caps inline height and reloads already-mounted views on republish", async () => {
  const client = new MockHostClient();
  const pluginId = "app_11111111-1111-4111-8111-111111111111";
  let snapshot = client.getSnapshot();
  const prefix = `https://host.test/v1/plugin-pages/${pluginId}/dark/${"a".repeat(43)}/`;
  let version = 1;
  const listeners = new Set<() => void>();
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  vi.spyOn(client, "getSnapshot").mockImplementation(() => snapshot);
  const read = vi.spyOn(client, "viewPluginPage").mockImplementation(async () => ({
    title: `Budget ${version}`,
    url: `${prefix}?version=${version}`,
  }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  try {
    await act(async () =>
      root.render(
        <TranscriptHostClientContext value={client}>
          <AppCard
            entry={{
              pluginId,
              id: "plugin:event",
              createdAt: new Date().toISOString(),
              kind: "plugin",
              title: "Budget",
              version: 1,
              runId: createId("run"),
            }}
          />
        </TranscriptHostClientContext>,
      ),
    );
    const frame = () => container.querySelector("[data-app-webview]")!;
    expect(JSON.parse(frame().getAttribute("data-isolation")!)).toEqual({
      incognito: undefined,
      sharedCookiesEnabled: false,
      thirdPartyCookiesEnabled: false,
      allowFileAccess: false,
    });
    press(container, "Report app height");
    expect(JSON.parse(frame().getAttribute("data-style")!).height).toBe(640);
    expect(JSON.parse(frame().getAttribute("data-container-style")!)).toMatchObject({
      height: 640,
      flex: 0,
    });
    const initial = appWebView.props!;
    expect(initial.originWhitelist).toEqual(["*"]);
    const navigate = (url: string, navigationType = "click", isTopFrame = true) =>
      initial.onShouldStartLoadWithRequest!({ url, navigationType, isTopFrame } as Parameters<
        NonNullable<WebViewProps["onShouldStartLoadWithRequest"]>
      >[0]);
    expect(navigate(prefix + "?version=1#chart")).toBe(true);
    expect(navigate(prefix + "?version=1#/router")).toBe(true);
    expect(navigate(prefix + "settings")).toBe(true);
    expect(navigate("https://host.test/v1/rpc/bootstrap.get")).toBe(false);
    expect(Linking.openURL).toHaveBeenLastCalledWith("https://host.test/v1/rpc/bootstrap.get");
    expect(
      initial.onShouldStartLoadWithRequest!({ url: "http://example.com/android" } as Parameters<
        NonNullable<WebViewProps["onShouldStartLoadWithRequest"]>
      >[0]),
    ).toBe(false);
    expect(Linking.openURL).toHaveBeenLastCalledWith("http://example.com/android");
    vi.mocked(Linking.openURL).mockClear();
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "opensteer://thread"])
      expect(navigate(url)).toBe(false);
    expect(navigate("https://example.com", "other")).toBe(false);
    expect(navigate("https://example.com", "click", false)).toBe(false);
    expect(Linking.openURL).not.toHaveBeenCalled();
    initial.onOpenWindow!({ nativeEvent: { targetUrl: "https://example.com" } } as Parameters<
      NonNullable<WebViewProps["onOpenWindow"]>
    >[0]);
    expect(Linking.openURL).toHaveBeenLastCalledWith("https://example.com");
    vi.mocked(Linking.openURL).mockClear();
    initial.onOpenWindow!({ nativeEvent: { targetUrl: "file:///etc/passwd" } } as Parameters<
      NonNullable<WebViewProps["onOpenWindow"]>
    >[0]);
    expect(Linking.openURL).not.toHaveBeenCalled();
    await act(() => initial.onLoad!({} as Parameters<NonNullable<WebViewProps["onLoad"]>>[0]));
    expect(container.textContent).toContain("Could not load this app");
    expect(container.querySelector("[data-app-webview]")).toBeNull();
    version = 2;
    snapshot = { ...snapshot, pluginViewVersions: { [pluginId]: 2 } };
    await act(async () => {
      for (const listener of listeners) listener();
    });
    expect(frame().getAttribute("data-uri")).toBe(prefix + "?version=2");
    expect(container.textContent).toContain("Budget 2");
    const fresh = appWebView.props!;
    await act(() =>
      fresh.onHttpError!({} as Parameters<NonNullable<WebViewProps["onHttpError"]>>[0]),
    );
    expect(frame()).not.toBeNull();
    await act(() =>
      fresh.onMessage!({
        nativeEvent: { data: JSON.stringify({ type: "opensteer-app:ready" }) },
      } as Parameters<NonNullable<WebViewProps["onMessage"]>>[0]),
    );
    await act(() => fresh.onLoad!({} as Parameters<NonNullable<WebViewProps["onLoad"]>>[0]));
    await act(() =>
      fresh.onHttpError!({} as Parameters<NonNullable<WebViewProps["onHttpError"]>>[0]),
    );
    expect(container.textContent).not.toContain("Could not load this app");
    expect(frame()).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    client.dispose();
  }
});

/*
 * An app is one live copy on a client. What can go wrong: the card keeps its
 * WebView while the tab has one too; closing the tab leaves the card without
 * its app; Open opens some other tab, or none; a Host that refuses the tab
 * leaves the card dead, or the person on a page for a tab that never was.
 */
describe("a plugin page's card and its tab", () => {
  // The mock's published "Trip budget", which no tab holds yet.
  const pluginId = "app_10000000-0000-4000-8000-000000000001";
  async function mount() {
    const client = new MockHostClient({ latencyMs: 0 });
    const view = vi.spyOn(client, "viewPluginPage").mockImplementation(async () => ({
      title: "Budget",
      url: `https://host.test/v1/plugin-pages/${pluginId}/dark/${"a".repeat(43)}/`,
    }));
    const openTab = vi.spyOn(client, "openTab");
    const tabs: TranscriptAppTabs = { show: vi.fn() };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <TranscriptHostClientContext value={client}>
          <TranscriptAppTabsContext value={tabs}>
            <AppCard
              entry={{
                pluginId,
                id: "plugin:event",
                createdAt: new Date().toISOString(),
                kind: "plugin",
                title: "Budget",
                version: 1,
                runId: createId("run"),
              }}
            />
          </TranscriptAppTabsContext>
        </TranscriptHostClientContext>,
      ),
    );
    return { client, container, openTab, tabs, view };
  }
  const frame = (container: HTMLElement) => container.querySelector("[data-app-webview]");

  it("opens its one tab and shows it, runs no copy of its own meanwhile, and comes back when it closes", async () => {
    const f = await mount();
    try {
      expect(frame(f.container)).not.toBeNull();
      await act(async () => press(f.container, "Open"));
      expect(f.openTab).toHaveBeenCalledExactlyOnceWith({ kind: "plugin", pluginId });
      const tab = await f.openTab.mock.results[0]!.value;
      expect(f.client.getSnapshot().tabs.get(tab.tabId)).toMatchObject({
        kind: "plugin",
        pluginId,
      });
      expect(f.tabs.show).toHaveBeenCalledWith(tab.tabId);
      expect(frame(f.container)).toBeNull();
      expect(f.view).toHaveBeenCalledTimes(1);
      await act(async () => press(f.container, "Open in Tabs"));
      expect(f.tabs.show).toHaveBeenCalledTimes(2);

      await act(async () => void (await f.client.closeTabs([tab.tabId])));
      expect(frame(f.container)).not.toBeNull();
      expect(f.container.textContent).not.toContain("Open in Tabs");
    } finally {
      f.client.dispose();
    }
  });

  it("can't confirm a lost open, checks the tab list and can try again", async () => {
    const f = await mount();
    try {
      f.openTab.mockRejectedValueOnce(new Error("This Host cannot open app tabs."));
      await act(async () => press(f.container, "Open"));
      expect(f.tabs.show).not.toHaveBeenCalled();
      const line = () => f.container.querySelector('[data-role="action-line"]')?.textContent ?? "";
      expect(line()).toContain("Couldn't confirm this app opened.");
      expect(line()).not.toContain("This Host cannot open app tabs.");
      expect(frame(f.container)).not.toBeNull();

      // No tab for the app: the check says it wasn't opened, and offers another go.
      await act(async () => press(f.container, "Check"));
      expect(line()).toContain("Not opened.");
      await act(async () => press(f.container, "Try again"));
      expect(f.tabs.show).toHaveBeenCalledTimes(1);
      expect(line()).toBe("");
    } finally {
      f.client.dispose();
    }
  });

  it("renders nothing for a pageless plugin and shows a muted Off notice without Open when turned off", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const rpc = client.rpc;
    const base = await rpc["plugins.get"]({ pluginId });
    if (!base.ok) throw new Error("Missing mock plugin");
    let state: Pick<typeof base.data.plugin, "decision" | "hasPage"> = {
      hasPage: false,
      decision: "allow",
    };
    Object.defineProperty(client, "rpc", {
      value: new Proxy(rpc, {
        get: (target, name) =>
          name === "plugins.get"
            ? async () => ({
                ...base,
                data: {
                  ...base.data,
                  plugin: { ...base.data.plugin, id: pluginId, name: "Budget", ...state },
                },
              })
            : Reflect.get(target, name),
      }),
    });
    const view = vi.spyOn(client, "viewPluginPage").mockResolvedValue({
      title: "Budget",
      url: `https://host.test/v1/plugin-pages/${pluginId}/dark/${"a".repeat(43)}/`,
    });
    const tabs: TranscriptAppTabs = { show: vi.fn() };
    const renderCard = async (key: string) => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      await act(async () =>
        root.render(
          <TranscriptHostClientContext value={client}>
            <TranscriptAppTabsContext value={tabs}>
              <AppCard
                key={key}
                entry={{
                  pluginId,
                  id: `plugin:${key}`,
                  createdAt: new Date().toISOString(),
                  kind: "plugin",
                  title: "Budget",
                  version: 1,
                  runId: createId("run"),
                }}
              />
            </TranscriptAppTabsContext>
          </TranscriptHostClientContext>,
        ),
      );
      return container;
    };
    try {
      const pageless = await renderCard("pageless");
      expect(pageless.textContent).toBe("");
      expect(frame(pageless)).toBeNull();

      state = { hasPage: true, decision: "refuse" };
      view.mockClear();
      const off = await renderCard("off");
      expect(off.textContent).toContain("Budget");
      expect(off.textContent).toContain(
        "Set this plugin to Allow in Settings → Plugins to open its page.",
      );
      expect(off.textContent).not.toContain("Open");
      expect(frame(off)).toBeNull();
    } finally {
      client.dispose();
    }
  });
});

it.each([false, true])(
  "renders full assistant replies with no expand button (Chat: %s)",
  (conversation) => {
    const view = setup(conversation);
    const fullText = `${"Mobile assistant answer. ".repeat(80)}MOBILE_FINAL_WORD`;
    view.render([
      {
        ...note,
        runId: null,
        id: "assistant-long",
        body: fullText,
        previewTruncated: false,
      },
    ]);
    expect(view.container.textContent).toContain("MOBILE_FINAL_WORD");
    expect(view.container.textContent).not.toContain("Read full reply");
    expect(view.container.textContent).not.toContain("Show full message");
  },
);

it.each([false, true])(
  "explains in plain words when a shared engine retired under another task's stop (Chat: %s)",
  (conversation) => {
    const view = setup(conversation);
    view.render([
      {
        ...run,
        interruptedCause: "engine-retired",
        status: "interrupted",
      },
    ]);
    expect(view.container.textContent).not.toContain("This run stopped.");
    expect(view.container.textContent).toContain("Run cut short");
    expect(view.container.textContent).toContain(
      "end its shared engine to make sure another task had stopped; it will start again when work next needs it",
    );
    expect(view.container.textContent).toContain("send a message to continue");
  },
);

it.each([false, true])(
  "says nothing stopped when a Run ended to wait on the person's answer (Chat: %s)",
  (conversation) => {
    const view = setup(conversation);
    view.render([{ ...run, interruptedCause: "request-hold", status: "interrupted" }, command]);
    expect(view.container.textContent).not.toContain("This run stopped.");
    expect(view.container.textContent).not.toContain("Stopped.");
    view.render([{ ...run, status: "interrupted" }, command]);
    expect(view.container.textContent).toContain(conversation ? "Stopped." : "This run stopped.");
  },
);

it("shows Check again on an unproven stop and calls recheckThreadStop without any force-unlock action", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const recheck = vi.spyOn(client, "recheckThreadStop").mockResolvedValue({ proven: false });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const threadId = ThreadIdSchema.parse(createId("thread"));
  const unproven: RunEntry = {
    ...run,
    error: {
      code: "execution_termination_unproven",
      message: "Stopping could not be confirmed.",
      retryable: false,
    },
    status: "failed",
  };
  const [group] = groupTranscriptEntries([unproven]);
  await act(async () => {
    root.render(
      <TranscriptHostClientContext value={client}>
        <TaskScopeContext
          value={{
            focused: true,
            hostClient: client,
            onOpenSubagent: () => undefined,
            onViewWork: () => undefined,
            threadId,
          }}
        >
          <PaneRow
            activityKey={null}
            conversation={false}
            group={group!}
            highlightRequestId={null}
            onOpenActivity={vi.fn()}
            onOpenStep={vi.fn()}
            onOpenThread={vi.fn()}
            spacingTop={0}
            viewerUserId={null}
          />
        </TaskScopeContext>
      </TranscriptHostClientContext>,
    );
  });
  expect(container.textContent).toContain("Couldn’t confirm this stopped");
  expect(container.textContent).toContain("Try again");
  expect(container.textContent).not.toContain("Force unlock");
  expect(container.textContent).not.toContain("Ignore");
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === "Try again",
  );
  expect(button).toBeDefined();
  await act(async () => {
    button!.click();
  });
  expect(recheck).toHaveBeenCalledWith(threadId);
  expect(container.textContent).toContain("Still couldn’t confirm this stopped");
  client.dispose();
});

// The reading model's rules, as a phone draws them (the spec's rules 1–9).
describe("a turn's trace", () => {
  const read = recall(command, {
    id: "tool:a:read",
    callId: "call-read",
    tool: { namespace: "antigravity", name: "read_file" },
    arguments: { path: "notes/calendar.md" },
  });
  const plugin = recall(command, {
    id: "tool:a:plugin",
    callId: "call-plugin",
    tool: { namespace: "antigravity", name: "mcp_opensteer_plugin_call" },
    arguments: { calls: { path: "gmail.messages_list" } },
  });
  const settled = { ...run, status: "completed" } satisfies RunEntry;
  const expanders = (container: HTMLElement, expanded: "true" | "false") =>
    [...container.querySelectorAll("button")].filter(
      (item) => item.getAttribute("aria-expanded") === expanded && item !== statusLine(container),
    );
  const shimmering = (container: HTMLElement) =>
    [...container.querySelectorAll('[data-shimmer="true"]')].map((item) => item.textContent);

  // Rules 1 and 2: a stretch of two or more rows is one group, whether or not prose came
  // before it; a stretch of one is that row; opened, a group lists its rows flat.
  it.each([
    ["with prose before it", [note]],
    ["with nothing before it", []],
  ])("folds a stretch of two steps into one group %s, and leaves one step a row", (_, before) => {
    const { container, render } = setup();
    render([settled, ...before, read, plugin, { ...note, id: "answer", body: "Done." }]);
    act(() => statusLine(container).click());
    const [group] = expanders(container, "false");
    expect(group).toBeDefined();
    expect(container.textContent).not.toContain("notes/calendar.md");
    act(() => group!.click());
    expect(group!.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Read calendar.md notes/calendar.md");
    expect(container.textContent).toContain("Called gmail.messages_list");
    expect(container.textContent).not.toContain("Mcp opensteer plugin call");

    render([settled, ...before, read, { ...note, id: "answer", body: "Done." }]);
    expect(expanders(container, "false")).toHaveLength(0);
    expect(container.textContent).toContain("Read calendar.md notes/calendar.md");
  });

  // Rule 3: the stretch under way draws as what it is doing now, its latest thought above it.
  it("draws the stretch under way as its live row, with the latest thought's line above it", () => {
    const { container, render } = setup();
    const arriving = {
      ...thought,
      id: "reasoning:a:mid",
      state: "streaming" as const,
      completedAt: null,
      text: "Cross-referencing invite attendees. Then the calendar.",
    };
    // A thought arriving is the live row itself, in its own words.
    render([run, note, read, arriving]);
    expect(container.textContent).not.toContain("Then the calendar.");
    expect(container.textContent).not.toContain("Thinking");
    expect(shimmering(container)).toEqual(["Cross-referencing invite attendees."]);
    // Once a step runs after it, the thought's line stands above the step, and only the step shimmers.
    render([
      run,
      note,
      read,
      { ...arriving, completedAt: run.createdAt, state: "done" },
      { ...plugin, completedAt: null, output: undefined, state: "running" },
    ]);
    const text = container.textContent ?? "";
    expect(text).not.toContain("notes/calendar.md");
    expect(text.indexOf("Cross-referencing")).toBeLessThan(
      text.lastIndexOf("Calling plugin tools"),
    );
    expect(shimmering(container)).toEqual(["Calling plugin tools"]);
    // The thought's line and the live head are one button: tapping either opens the group.
    const [live] = expanders(container, "false");
    expect(expanders(container, "false")).toHaveLength(1);
    expect(live!.textContent).toMatch(
      /^Cross-referencing invite attendees\..*Calling plugin tools$/u,
    );
    act(() => live!.click());
    // Open, it is a group like any other: its sentence, then its rows. It is the same button,
    // so a screen reader's place stays on it.
    const [group] = expanders(container, "true");
    expect(group).toBe(live);
    expect(group!.textContent).not.toContain("Cross-referencing");
    expect(container.textContent).toContain("Read calendar.md notes/calendar.md");
    expect(container.textContent).toContain("Calling plugin tools");
    // The call still running shimmers in its own row; what finished is still.
    expect(shimmering(container)).toEqual(["Calling plugin tools"]);
  });

  // A long stretch opens to its latest rows, and earlier ones a page at a time.
  it("opens a long stretch to its latest forty steps, and shows earlier ones on request", () => {
    const { container, render } = setup();
    const reads = Array.from({ length: 90 }, (_, i) =>
      recall(command, {
        id: `tool:a:read-${i}`,
        callId: `call-read-${i}`,
        tool: { namespace: "antigravity", name: "read_file" },
        arguments: { path: `notes/day-${i}.md` },
      }),
    );
    render([settled, ...reads, { ...note, id: "answer", body: "Done." }]);
    act(() => statusLine(container).click());
    act(() => expanders(container, "false")[0]!.click());
    const drawn = () => (container.textContent?.match(/notes\/day-\d+\.md/gu) ?? []).length;
    expect(drawn()).toBe(40);
    expect(container.textContent).toContain("notes/day-89.md");
    expect(container.textContent).not.toContain("notes/day-49.md");
    press(container, "Show 40 earlier steps");
    expect(drawn()).toBe(80);
    press(container, "Show 10 earlier steps");
    expect(drawn()).toBe(90);
    expect(container.textContent).toContain("notes/day-0.md");
    expect(container.textContent).not.toContain("earlier step");
  });

  // Parallel calls: every call still running in an opened group shimmers as the live row
  // does, while the Host is in reach; out of reach nothing moves.
  it("shimmers each call still running in an opened live group, and only while in reach", () => {
    const { container, render } = setup();
    const entries = [
      run,
      note,
      { ...read, completedAt: null, output: undefined, state: "running" as const },
      { ...plugin, completedAt: null, output: undefined, state: "running" as const },
    ];
    render(entries);
    act(() => expanders(container, "false")[0]!.click());
    expect(shimmering(container)).toEqual([
      expect.stringMatching(/^Reading/u),
      "Calling plugin tools",
    ]);
    render(entries, {}, false);
    expect(shimmering(container)).toEqual([]);
  });

  // A step stopped part way says so in a muted word, never as a failure.
  it("says a stopped step stopped, muted, where a failed one says failed", () => {
    const { container, render } = setup();
    const stopped = recall(command, {
      id: "tool:a:stopped",
      callId: "call-stopped",
      state: "stopped",
    });
    render([settled, note, stopped, { ...note, id: "answer", body: "Done." }]);
    act(() => statusLine(container).click());
    const row = [...container.querySelectorAll("button")].find((item) =>
      item.textContent?.startsWith("Ran"),
    )!;
    expect(row.textContent).toMatch(/stopped$/u);
    expect(row.textContent).not.toContain("failed");
    expect(row.getAttribute("aria-label")).toContain("stopped");
    expect(row.querySelector("[data-tint]")?.getAttribute("data-tint")).toBe(color.mutedDim);
  });

  // Rule 4: a live trace that ends on nothing under way ends on one Thinking line.
  it("ends a live trace on a Thinking line, and leaves it to the status line while it waits", () => {
    const { container, render } = setup();
    render([run, read, note]);
    expect(container.textContent).toMatch(/Thinking$/u);
    expect(shimmering(container)).toContain("Thinking");
    render([{ ...run, status: "waiting" }, read, note]);
    expect(container.textContent).not.toContain("Thinking");
    expect(statusLine(container).textContent).toContain("Waiting for you");
    // Only plain work shimmers: a turn waiting on the person is still.
    expect(shimmering(container)).toEqual([]);
    render([settled, read, note]);
    expect(container.textContent).not.toContain("Thinking");
  });

  // Rule 5: plainly working, the status line says for how long, and ticks.
  it("keeps ticking while the conversation is visible under Running now", () => {
    vi.useFakeTimers({ now: Date.parse(run.createdAt) + 12_000, toFake: ["Date", "setInterval"] });
    try {
      stack.sheet = true;
      const { container, render } = setup();
      render([run, read]);
      expect(statusLine(container).textContent).toBe("Working · 12s");
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(statusLine(container).textContent).toBe("Working · 13s");
      expect(statusLine(container).getAttribute("aria-expanded")).toBe("true");
      render([{ ...run, status: "completed", endedAt: new Date(Date.now()).toISOString() }, read]);
      expect(statusLine(container).textContent).toMatch(/^Worked/u);
      expect(shimmering(container)).toEqual([]);
    } finally {
      stack.sheet = false;
      vi.useRealTimers();
    }
  });

  // The first second already has its clock, so the line holds its width as it starts.
  it("reads Working · 0s in its first second", () => {
    vi.useFakeTimers({ now: Date.parse(run.createdAt) + 400, toFake: ["Date", "setInterval"] });
    try {
      const { container, render } = setup();
      render([run, read]);
      expect(statusLine(container).textContent).toBe("Working · 0s");
      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(statusLine(container).textContent).toBe("Working · 1s");
    } finally {
      vi.useRealTimers();
    }
  });

  // Out of the Host's reach nothing moves: no clock stopped at a time, no shimmer, and
  // the stretch under way reads as its sentence until the Host is back.
  it("says only Working out of the Host's reach, and draws the stretch under way as its sentence", () => {
    vi.useFakeTimers({ now: Date.parse(run.createdAt) + 12_000, toFake: ["Date", "setInterval"] });
    try {
      const { container, render } = setup();
      const entries = [run, note, read, plugin];
      render(entries, {}, false);
      expect(statusLine(container).textContent).toBe("Working");
      expect(shimmering(container)).toEqual([]);
      const [group] = expanders(container, "false");
      expect(group!.textContent).toBe("Read 1 file and called 1 plugin tool");
      render(entries);
      expect(statusLine(container).textContent).toBe("Working · 12s");
      expect(shimmering(container)).not.toContain("Working · 12s");
    } finally {
      vi.useRealTimers();
    }
  });

  // A trace that is not live reads what the Run left open as done: a thought cut off
  // by the Run's end is its own words, and opened it is a Thought, never Thinking.
  it("reads a thought the Run left open in a settled turn as a thought, not as Thinking", () => {
    const { container, render } = setup();
    const cut = { ...thought, state: "streaming" as const, completedAt: null };
    render([settled, read, cut, { ...note, id: "answer", body: "Done." }]);
    act(() => statusLine(container).click());
    const [group] = expanders(container, "false");
    act(() => group!.click());
    const row = expanders(container, "false").find((item) =>
      item.querySelector('[data-symbol="asterisk"]'),
    )!;
    expect(row.textContent).toBe(thought.text);
    act(() => row.click());
    expect(row.textContent).toBe("Thought");
    expect(container.textContent).not.toContain("Thinking");
  });

  // A thought opened in a group reads at its full length, since the group's list scrolls;
  // standing alone it reads in its own bounded box.
  it("bounds an opened thought only where it stands alone", () => {
    // The bounded boxes the thought's text stands in, innermost first.
    const bounded = (container: HTMLElement) => {
      const body = [...container.querySelectorAll("p")].find(
        (p) => p.textContent === thought.text,
      )!;
      const boxes: string[] = [];
      for (let node = body.parentElement; node !== null; node = node.parentElement)
        if (node.getAttribute("data-style")?.includes('"maxHeight"'))
          boxes.push(node.getAttribute("data-style")!);
      return boxes;
    };
    const { container, render } = setup();
    render([settled, thought, { ...note, id: "answer", body: "Done." }]);
    act(() => statusLine(container).click());
    act(() => expanders(container, "false")[0]!.click());
    expect(bounded(container)).toEqual([expect.stringContaining('"maxHeight":260')]);

    const inGroup = setup();
    inGroup.render([settled, read, thought, { ...note, id: "answer", body: "Done." }]);
    act(() => statusLine(inGroup.container).click());
    act(() => expanders(inGroup.container, "false")[0]!.click());
    const row = expanders(inGroup.container, "false").find((item) =>
      item.querySelector('[data-symbol="asterisk"]'),
    )!;
    act(() => row.click());
    const boxes = bounded(inGroup.container);
    // Only the group's own list bounds it.
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).not.toContain('"maxHeight":260');
  });

  // What the reader opened stays open when the list unmounts the row and draws it
  // again, and a thought opened in the live stretch stays open once it is a row alone.
  it("remembers an opened group and an opened thought across the row leaving the list", () => {
    const { container, clear, render } = setup();
    const entries = [run, read, plugin, note];
    render(entries);
    const [group] = expanders(container, "false");
    act(() => group!.click());
    clear();
    render(entries);
    expect(expanders(container, "true")).toHaveLength(1);
    expect(container.textContent).toContain("Called gmail.messages_list");

    const later = setup();
    const streaming = { ...thought, state: "streaming" as const, completedAt: null };
    later.render([run, note, streaming]);
    // The stretch under way is one thought: a live group of one row.
    act(() => expanders(later.container, "false")[0]!.click());
    const row = expanders(later.container, "false")[0]!;
    act(() => row.click());
    expect(row.textContent).toBe("Thinking");
    later.render([settled, note, thought]);
    act(() => statusLine(later.container).click());
    const [alone] = expanders(later.container, "true");
    expect(alone!.textContent).toBe("Thought");
    expect(alone!.querySelector('[data-symbol="asterisk"]')).not.toBeNull();
  });

  // A conversation's turn keeps its reply and what stands with it close; a task's turn
  // gives a stretch of work air from the prose around it.
  it("keeps a conversation's turn close and gives a task's turn its trace's air", () => {
    // The turn's own box, inside the row's spacing.
    const gap = (container: HTMLElement) =>
      JSON.parse(
        container.firstElementChild?.firstElementChild?.getAttribute("data-style") ?? "null",
      ) as unknown;
    const task = setup();
    task.render([settled, read, note]);
    expect(gap(task.container)).toEqual({ gap: 6 });
    const chat = setup(true);
    chat.render([settled, read, note]);
    expect(gap(chat.container)).toEqual({ gap: 2 });
  });

  // Rule 6: a thought's row is the thought; opened, it is titled and reads as Markdown.
  it("labels a thought by its own words, and opens to its title and its whole text", () => {
    const { container, render } = setup();
    const firstSentence = "The draft must be checked against the calendar first.";
    const full = `**${firstSentence}**\n\nWork Gmail requires inspection next.`;
    render([
      settled,
      { ...thought, completedAt: "2026-08-16T10:00:06.000Z", text: full },
      { ...note, id: "answer", body: "Done." },
    ]);
    act(() => statusLine(container).click());
    const [row] = expanders(container, "false");
    expect(row!.textContent).toBe(`${firstSentence}6s`);
    expect(row!.querySelector('[data-symbol="asterisk"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Work Gmail requires inspection next.");
    act(() => row!.click());
    expect(row!.getAttribute("aria-expanded")).toBe("true");
    expect(row!.textContent).toBe("Thought for 6s");
    // The whole thought, as Markdown, under its title.
    const body = [...container.querySelectorAll("p")].find((p) => p.textContent === full);
    expect(body).toBeDefined();
  });

  it("titles an opened thought Thinking while it arrives", () => {
    const { container, render } = setup();
    render([run, read, note, { ...thought, state: "streaming", completedAt: null }]);
    const [live] = expanders(container, "false");
    act(() => live!.click());
    const [row] = expanders(container, "false");
    expect(row!.textContent).toBe(thought.text);
    act(() => row!.click());
    expect(row!.textContent).toBe("Thinking");
  });

  // A subagent's own steps read by the same rules: what it wrote parts its stretches,
  // and only the stretch at the end is under way.
  it("draws a subagent's steps as a turn's trace: groups between its words, the end live", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const said = {
      kind: "message" as const,
      id: "node-message",
      createdAt: run.createdAt,
      text: "Found it.",
    };
    const thinking = { ...thought, state: "streaming" as const, completedAt: null };
    const draw = (active: boolean) =>
      act(() =>
        root.render(
          <SubagentSteps
            active={active}
            agentScope={{ onOpen: vi.fn() }}
            entries={[read, plugin, said, thinking]}
            live
            onOpenStep={vi.fn()}
          />,
        ),
      );
    draw(true);
    const text = () => container.textContent ?? "";
    expect(text()).not.toContain("notes/calendar.md");
    // The thought arriving after its words is the live row, and the only thing that shimmers.
    expect(text().indexOf("Found it.")).toBeLessThan(text().lastIndexOf(thought.text));
    expect(shimmering(container)).toEqual([thought.text]);
    // Settled, the thought it ended on is a row of its own words, and nothing is live.
    draw(false);
    expect(shimmering(container)).toEqual([]);
    expect(text()).toMatch(new RegExp(`${thought.text}$`, "u"));
  });

  // Before a subagent has steps, the screen's own line says what it is doing; its trace
  // draws nothing, not even a Thinking line.
  it("draws nothing for a subagent with no steps yet", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() =>
      root.render(
        <SubagentSteps
          active
          agentScope={{ onOpen: vi.fn() }}
          entries={[]}
          live
          onOpenStep={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toBe("");
  });

  // The subagents it started stand beside its trace as cards; while one of them still
  // runs and it does nothing else, its trace ends waiting on them.
  const child = (key: string, endedAt: string | null) => ({
    kind: "agent" as const,
    card: {
      key,
      origin: "subagent" as const,
      kind: "subagent" as const,
      noun: "Subagent" as const,
      nodeId: key,
      parentNodeId: null,
      title: `Child ${key}`,
      tone: endedAt === null ? ("working" as const) : ("finished" as const),
      word: endedAt === null ? "Working" : "Done",
      moving: endedAt === null,
      lastKnown: false,
      stopSupported: false,
      stopping: false,
      detail: [],
      children: [],
      line: null,
      modelLabel: null,
      startedAt: run.createdAt,
      endedAt,
      opens: null,
      requestId: null,
      announcement: "",
      workflow: null,
      task: null,
    },
  });

  it("ends a subagent's trace waiting on the subagents it started that still run", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() =>
      root.render(
        <SubagentSteps
          active
          agentScope={{ onOpen: vi.fn() }}
          entries={[read, child("a", null), child("b", null), child("c", run.createdAt)]}
          live
          onOpenStep={vi.fn()}
        />,
      ),
    );
    expect(shimmering(container)).toEqual(["Waiting on 2 subagents"]);
    expect(container.textContent).toMatch(/Waiting on 2 subagents$/u);
  });

  // What a stretch under way is doing can change with none of its rows changing: once the
  // subagent it waits on finishes, the same stretch is thinking.
  it("says the stretch under way is thinking once the subagent it waited on finishes", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const draw = (endedAt: string | null) =>
      act(() =>
        root.render(
          <SubagentSteps
            active
            agentScope={{ onOpen: vi.fn() }}
            entries={[child("a", endedAt), read]}
            live
            onOpenStep={vi.fn()}
          />,
        ),
      );
    draw(null);
    expect(shimmering(container)).toEqual(["Waiting on 1 subagent"]);
    draw(run.createdAt);
    expect(shimmering(container)).toEqual(["Thinking"]);
    expect(container.textContent).not.toContain("Waiting on");
  });

  // Reveal: a step a link or a search names opens the group holding it.
  it("opens the group holding a revealed step", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const [group] = groupTranscriptEntries([settled, read, plugin, note]);
    act(() =>
      root.render(
        <TranscriptGroupRow
          group={group!}
          highlightRequestId={null}
          onOpenStep={vi.fn()}
          onOpenThread={vi.fn()}
          onToggleOpen={vi.fn()}
          open
          reveal={plugin.id}
          spacingTop={0}
          viewerUserId={null}
        />,
      ),
    );
    expect(expanders(container, "true")).toHaveLength(1);
    expect(container.textContent).toContain("Called gmail.messages_list");
  });

  it("keeps an earlier explicit final_answer visible alongside the trailing reply when folded", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const fullAnswer: MessageEntry = {
      ...note,
      id: "msg-final-1",
      body: "Across recent threads, builders split writing and reviewing across different model families to break self-preference bias and isolate worktrees cleanly.",
      phase: "final_answer",
    };
    const trailing: MessageEntry = {
      ...note,
      id: "msg-tail-2",
      body: "Double checked the links above.",
    };
    const [group] = groupTranscriptEntries([
      { ...settled, replyMessageId: trailing.id },
      read,
      fullAnswer,
      read,
      trailing,
    ]);
    act(() =>
      root.render(
        <TranscriptGroupRow
          group={group!}
          highlightRequestId={null}
          onOpenStep={vi.fn()}
          onOpenThread={vi.fn()}
          onToggleOpen={vi.fn()}
          open={false}
          spacingTop={0}
          viewerUserId={null}
        />,
      ),
    );
    expect(container.textContent).toContain("Across recent threads");
    expect(container.textContent).toContain("Double checked the links above.");
    const actions = container.querySelectorAll('[aria-label="Copy reply"]');
    expect(actions).toHaveLength(1);
    expect(actions[0]?.getAttribute("data-copy")).toBe(trailing.body);
  });
});

vi.mock("../report-mail.js", () => ({ contactSupport: vi.fn() }));

it("draws what a chat says as it comes, over its typing, and all of it once answered", () => {
  const { container, render } = setup(true);
  const waited: RunEntry = { ...run, personWaiting: true };
  const second: MessageEntry = { ...note, id: "message:a:2", body: "Found your flight." };
  const typing = () => container.querySelector('[aria-label="Opensteer is replying"]');
  render([waited, note], { chat: true });
  expect(container.textContent).toContain(note.body);
  expect(typing()).not.toBeNull();
  render([{ ...waited, replyMessageId: second.id, status: "completed" }, note, second], {
    chat: true,
  });
  expect(container.textContent).toContain(note.body);
  expect(container.textContent).toContain(second.body);
  expect(typing()).toBeNull();
  // Any other conversation keeps what was said on the way with the reply's steps.
  render([waited, note]);
  expect(container.textContent).not.toContain(note.body);
});
