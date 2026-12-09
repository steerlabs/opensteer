// @vitest-environment happy-dom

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
  groupTranscriptEntries,
  placeList,
  type DelegationEntry,
  type HostClient,
  type TranscriptFixtureSnapshot,
  type MessageEntry,
  type NodeEntry,
  type PlaceEntry,
  type ReasoningEntry,
  type RunEntry,
  type ToolEntry,
  type TranscriptEntry,
} from "@opensteer/client/host";
import { mockComputerUseToolRefs, mockComputerUseTurn, withToolStep } from "@opensteer/client/mock";
import { MockHostClient } from "@opensteer/client/mock";
import { scopedTranscriptFixture } from "@opensteer/client/test-support";
import { ThreadIdSchema } from "@opensteer/core";
import {
  TranscriptAppTabsContext,
  TranscriptSurfacesContext,
  TracePlace,
  type TranscriptAppTabs,
  type TranscriptSurfaces,
} from "./surface-chips.js";
import { TranscriptGroupRow, replyActivityKeys } from "./transcript.js";
import { AgentMemoryContext } from "./subagent-rows.js";
import { TaskScopeContext } from "./task-line.js";
import { AppCard } from "./app-card.js";
import { AppFrame } from "./app-frame.js";
import { TranscriptHostClientContext } from "./attachment-views.js";

// Exercise the actual native renderer's state and hierarchy with DOM hosts.
// The platform controls and animation drivers are outside this regression.
const appWebView = vi.hoisted(() => ({
  platform: "ios",
  props: null as WebViewProps | null,
  injectJavaScript: vi.fn<(script: string) => void>(),
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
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
}));
vi.mock("../ui/motion.js", () => ({
  appear: undefined,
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
  Symbol: ({ name }: { name: string }) => <i data-symbol={name} />,
}));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => <i data-chat-orb /> }));
vi.mock("./settings/engine-mark.js", () => ({
  EngineMark: ({ driverKind }: { driverKind: string }) => <i data-engine={driverKind} />,
}));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
// The native menu's Activity item, as `messageActions` titles it.
vi.mock("./message-hold.js", () => ({
  MessageHold: (props: { children: ReactNode; onActivity?: () => void }) => (
    <>
      {props.children}
      {props.onActivity ? <button onClick={props.onActivity}>Run details</button> : null}
    </>
  ),
  MessageMore: (props: { reportId: string }) => <i data-message-more={props.reportId} />,
}));
vi.mock("../ui/copy-mark.js", () => ({ CopyMark: () => null }));
vi.mock("./attachment-views.js", async () => ({
  MessageAttachments: () => null,
  TranscriptHostClientContext: (await import("react")).createContext<
    import("@opensteer/client/host").HostClient | null
  >(null),
}));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: ({ text }: { text: string }) => <p>{text}</p>,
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

function setup(conversation = false, surfaces: TranscriptSurfaces | null = null) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const onOpenStep = vi.fn();
  const onOpenActivity = vi.fn();
  const onOpenThread = vi.fn();
  return {
    container,
    onOpenActivity,
    onOpenThread,
    onOpenStep,
    render(
      entries: TranscriptEntry[],
      grouping: Parameters<typeof groupTranscriptEntries>[1] = {},
    ) {
      const groups = groupTranscriptEntries(entries, grouping);
      const group = groups[0];
      if (!group) throw new Error("Missing turn");
      void act(() =>
        root.render(
          <TranscriptSurfacesContext value={surfaces}>
            <PaneRow
              activityKey={replyActivityKeys(groups).get(group.key) ?? null}
              conversation={conversation}
              group={group}
              highlightRequestId={null}
              onOpenActivity={onOpenActivity}
              onOpenStep={onOpenStep}
              onOpenThread={onOpenThread}
              spacingTop={0}
              viewerUserId={null}
            />
          </TranscriptSurfacesContext>,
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

it("marks a failed step by its glyph's tint and its read-out, never a word in the line", () => {
  const failedCommand = recall(command, {
    id: "tool:a:2",
    callId: "call-2",
    state: "failed",
    isError: true,
    arguments: { command: "second-command" },
    output: { text: "exit 1" },
  });
  const { container, render } = setup(false);
  render([run, command, failedCommand]);
  expect(container.textContent).not.toMatch(/\bfailed\b/u);
  const labels = [...container.querySelectorAll("[aria-label]")].map((item) =>
    item.getAttribute("aria-label"),
  );
  expect(labels.some((label) => label?.endsWith("1 failed"))).toBe(true);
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

  it("windows a long open trace and reveals its earlier rows", () => {
    const { container, render } = setup();
    const notes = Array.from({ length: 32 }, (_, i) => ({
      ...note,
      id: `note-${i}`,
      body: `Trace note ${i}.`,
    }));
    render([run, ...notes]);
    expect(container.querySelectorAll("p")).toHaveLength(30);
    expect(container.textContent).not.toContain("Trace note 0.");
    expect(container.textContent).toContain("Trace note 31.");
    press(container, "Show 2 earlier steps");
    expect(container.querySelectorAll("p")).toHaveLength(32);
    expect(container.textContent).toContain("Trace note 0.");
    expect(container.textContent).not.toContain("earlier steps");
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

  // Failure mode: the status line jumps from below the reply to above it when
  // the run ends, or the agent's words remount as tools arrive.
  it("leads with one status line and keeps the agent's words mounted as tools arrive and the run ends", () => {
    const { container, render } = setup();
    render([run, thought, note]);
    const message = container.querySelector("p");
    const status = statusLine(container);
    const next = { ...thought, id: "reasoning:a:2", text: "A new independent thought." };
    render([run, thought, note, command, next]);
    expect(container.querySelector("p")).toBe(message);
    expect(statusLine(container)).toBe(status);
    const answer = { ...note, id: "final-answer", body: "Final answer after the work." };
    render([{ ...run, status: "completed" }, thought, note, command, next, answer]);
    expect(container.textContent).not.toContain(note.body);
    expect(container.textContent).toContain(answer.body);
    expect(statusLine(container)).toBe(status);
    expect(status.textContent).toBe("Worked for 2s");
    const text = container.textContent!;
    expect(text.indexOf("Worked")).toBeLessThan(text.indexOf(answer.body));
  });

  it("keeps the same status line through writing, waiting, stopping and the end, opening every step in place", () => {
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
      [run, "Writing"],
      [{ ...run, status: "waiting" }, "Waiting for you"],
      [{ ...run, stopping: true }, "Stopping"],
    ];
    for (const [phase, label] of phases) {
      render([phase, command, note, answer]);
      expect(container.querySelectorAll("p")[1]).toBe(message);
      expect(statusLine(container)).toBe(status);
      expect(status.textContent).toContain(label);
    }

    // Answered, the turn is its last word under a closed "Worked" line, and the
    // steps are not drawn at all, not merely hidden.
    const answered = [
      { ...run, replyMessageId: answer.id, status: "completed" } satisfies RunEntry,
      command,
      note,
      { ...answer, streaming: false },
    ];
    render(answered);
    expect(statusLine(container)).toBe(status);
    expect(status.textContent).toMatch(/^Worked/u);
    expect(status.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelectorAll("p")).toHaveLength(1);
    expect(container.querySelector("p")).toBe(message);
    expect(container.textContent).not.toContain("Ran a command");

    // Opened, every step is back where it happened, between the words.
    act(() => status.click());
    expect(status.getAttribute("aria-expanded")).toBe("true");
    const text = container.textContent!;
    expect(text.indexOf("Worked")).toBeLessThan(text.indexOf("Ran a command"));
    expect(text.indexOf("Ran a command")).toBeLessThan(text.indexOf(note.body));
    expect(text.indexOf(note.body)).toBeLessThan(text.indexOf(answer.body));
    expect(container.querySelectorAll("p")[1]).toBe(message);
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

/** A task's turn leads with its status line, which opens and closes its steps. */
function statusLine(container: HTMLElement): HTMLElement {
  const line = container.querySelector("button");
  if (!line) throw new Error("No status line");
  return line;
}

// Ways an old delegation's line can fail: it opens the conversation that
// handed the work out instead of the one that did it, where the task, its
// result and the pages it used are; or a failure reads like a finish.
describe("a turn's subagents", () => {
  const threadId = "thread_subagents";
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
  async function pane() {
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
      getThreadItemText: () => undefined,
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

  it("folds one app's steps into one row and lists them as a timeline", () => {
    const { container, render, onOpenStep } = setup();
    render(slack("settled"));
    expect(statusLine(container).textContent).toBe("Worked for 1m 27s");
    act(() => statusLine(container).click());
    const text = container.textContent ?? "";
    expect(text).toContain("Listed apps on a Mac");
    expect(text).toContain("Used Slack");
    expect(text).toContain("10 steps on Alex's MacBook Pro");
    expect(text).not.toContain("Integration call");
    for (const reference of mockComputerUseToolRefs) expect(text).not.toContain(reference);
    expect(container.querySelector('[data-symbol="laptopcomputer"]')).not.toBeNull();

    press(container, "Used Slack");
    const row = [...container.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("Used Slack"),
    );
    expect(row?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain(
      "Stopped. Another window of this app came to the front.",
    );
    expect(container.textContent).toContain('Clicked "Opensteer 2", then waited 2000 ms');
    // A step that stopped and looked again is marked as a stop, not an error.
    const stop = [...container.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("Stopped. Another window of this app came to the front."),
    );
    expect(stop?.querySelector("[data-symbol]")?.getAttribute("data-symbol")).toBe("stop.circle");
    press(container, "Stopped. Another window of this app came to the front.");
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

it("renders an addressed message as an assistant message in its own row", () => {
  const view = setup();
  view.render([{ ...note, id: "notice", addressedToUserId: "person", body: "Milestone passed." }]);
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
    return { client, tab, stop, open, surfaces: { hostClient: client, threadId, open } };
  }
  it("presses the exact destination, marks only the newest stop live, and disables an ended stop", async () => {
    const f = fixture();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const draw = () =>
      act(() =>
        root.render(
          <TranscriptSurfacesContext value={f.surfaces}>
            <TracePlace entry={f.stop} latest={false} />
            <TracePlace entry={{ ...f.stop, id: "newest" }} latest />
          </TranscriptSurfacesContext>,
        ),
      );
    try {
      draw();
      const stops = container.querySelectorAll("button");
      expect(stops[0]!.getAttribute("aria-label")).not.toContain("agent working");
      expect(stops[1]!.getAttribute("aria-label")).toContain("agent working");
      act(() => stops[1]!.click());
      expect(f.open).toHaveBeenCalledExactlyOnceWith({ kind: "tab", tabId: f.tab.key });
      await act(async () => void (await f.client.closeTabs([f.tab.key])));
      expect(container.querySelectorAll("button:disabled")).toHaveLength(2);
      act(() => container.querySelector<HTMLButtonElement>("button")!.click());
      expect(f.open).toHaveBeenCalledTimes(1);
    } finally {
      f.client.dispose();
    }
  });
  it("removes the live stop mark when a completed task is reopened", () => {
    const f = fixture();
    try {
      const view = setup(false, f.surfaces);
      view.render([run, f.stop]);
      expect(
        view.container.querySelector(`[aria-label^="${f.tab.title}"]`)?.getAttribute("aria-label"),
      ).toContain("agent working");
      view.render([{ ...run, status: "completed" }, f.stop]);
      press(view.container, "Worked");
      expect(
        view.container.querySelector(`[aria-label^="${f.tab.title}"]`)?.getAttribute("aria-label"),
      ).not.toContain("agent working");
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
    let state: { hasPage: boolean; access: "all" | "off" } = { hasPage: false, access: "all" };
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

      state = { hasPage: true, access: "off" };
      view.mockClear();
      const off = await renderCard("off");
      expect(off.textContent).toContain("Budget");
      expect(off.textContent).toContain(
        "This plugin is turned off. Turn it on in Settings → Plugins.",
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
  expect(container.textContent).toContain("Check again");
  expect(container.textContent).not.toContain("Force unlock");
  expect(container.textContent).not.toContain("Ignore");
  const button = [...container.querySelectorAll("button")].find(
    (node) => node.textContent === "Check again",
  );
  expect(button).toBeDefined();
  await act(async () => {
    button!.click();
  });
  expect(recheck).toHaveBeenCalledWith(threadId);
  expect(container.textContent).toContain("Still couldn’t confirm this stopped");
  client.dispose();
});

describe("mobile compact trace and work-group disclosures", () => {
  it("starts active reasoning collapsed and drops its preview sentence when opened so it never duplicates", () => {
    const { container, render } = setup();
    const firstSentence = "Tab list reveals an open session with a Cal.com subject.";
    const fullText = `${firstSentence} Work Gmail requires inspection next.`;
    render([
      run,
      {
        ...thought,
        state: "streaming",
        completedAt: null,
        text: fullText,
      },
    ]);
    // Starts collapsed showing the 1-line preview only, not the full paragraph.
    expect(container.textContent).toContain(firstSentence);
    expect(container.textContent).not.toContain("Work Gmail requires inspection next.");
    const toggle = [...container.querySelectorAll("button")].find((node) =>
      node.textContent?.includes(firstSentence),
    );
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");

    act(() => toggle!.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    // Preview sentence is dropped from the header when open so it appears exactly once in the body.
    expect(container.textContent?.split(firstSentence).length).toBe(2);
    expect(container.textContent).toContain("Work Gmail requires inspection next.");
  });

  it("folds multi-step stretches after prose into a collapsible WorkGroupRow with normalized tool labels", () => {
    const { container, render } = setup();
    const antigravityRead = recall(command, {
      id: "tool:a:read",
      callId: "call-read",
      tool: { namespace: "antigravity", name: "read_file" },
      arguments: { path: "notes/calendar.md" },
    });
    const antigravityPlugin = recall(command, {
      id: "tool:a:plugin",
      callId: "call-plugin",
      tool: { namespace: "antigravity", name: "mcp_opensteer_plugin_call" },
      arguments: { calls: { path: "gmail.messages_list" } },
    });
    render([
      run,
      note,
      antigravityRead,
      antigravityPlugin,
      {
        ...thought,
        id: "reasoning:a:mid",
        state: "streaming",
        completedAt: null,
        text: "Cross-referencing invite attendees.",
      },
    ]);
    // Collapsed group surfaces live thought preview before expansion.
    expect(container.textContent).toContain("Cross-referencing invite attendees.");
    expect(container.textContent).not.toContain("notes/calendar.md");

    const groupToggle = [...container.querySelectorAll("button")].find(
      (node) => node.getAttribute("aria-expanded") === "false",
    );
    expect(groupToggle).toBeDefined();
    act(() => groupToggle!.click());
    expect(groupToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Read a file");
    expect(container.textContent).toContain("notes/calendar.md");
    expect(container.textContent).toContain("Called gmail.messages_list");
    expect(container.textContent).not.toContain("Mcp opensteer plugin call");
  });
});

vi.mock("../report-mail.js", () => ({ contactSupport: vi.fn() }));
