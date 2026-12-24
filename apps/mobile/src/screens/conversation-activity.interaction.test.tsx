import { testHostConnection } from "@opensteer/client/test-support";
// @vitest-environment happy-dom

import type {
  HostClient,
  TranscriptFixtureSnapshot,
  MessageEntry,
  ReasoningEntry,
  RunEntry,
  ToolEntry,
  TranscriptEntry,
} from "@opensteer/client/host";
import { MockHostClient, withToolStep } from "@opensteer/client/mock";
import {
  scopedTranscriptFixture,
  tabFixture,
  tabStoreFixture,
} from "@opensteer/client/test-support";
import { createId, RunIdSchema, TabIdSchema, ThreadIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * Run details: what one of Opensteer's replies did, in a native sheet opened on
 * purpose. What can go wrong: the Chat title still poses as a control; a
 * reply's menu opens another reply's
 * steps; the sheet freezes on what the reply had done when it opened; a step
 * cannot be opened from it; a reply no longer loaded leaves an empty sheet.
 */

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  goBack: vi.fn(),
  hostClient: null as HostClient | null,
  navigate: vi.fn(),
  setOptions: vi.fn(),
}));

vi.mock("../thread/settings/engine-mark.js", () => ({ EngineMark: () => null }));
vi.mock("../voice/pill-mic.js", () => ({ PillMic: () => null }));
vi.mock("react-native-webview", () => ({ WebView: () => null }));
vi.mock("react-native", () => {
  type Children = { readonly children?: ReactNode };
  return {
    Platform: { OS: "ios", select: (choices: { ios?: unknown }) => choices.ios },
    Pressable: (props: {
      readonly accessibilityHint?: string;
      readonly accessibilityLabel?: string;
      readonly children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
      readonly onPress?: () => void;
    }) => (
      <button
        aria-description={props.accessibilityHint}
        aria-label={props.accessibilityLabel}
        onClick={props.onPress}
      >
        {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
      </button>
    ),
    ScrollView: ({ children }: Children) => <div>{children}</div>,
    StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
    Text: ({ children }: Children) => <span>{children}</span>,
    View: (props: Children & { readonly accessibilityLabel?: string }) => (
      <div aria-label={props.accessibilityLabel}>{props.children}</div>
    ),
    // The window as a phone at the default text size reports it.
    useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
  };
});
vi.mock("../thread/place-tile.js", () => ({ PlaceTile: () => null }));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: { readonly accessibilityLabel?: string; readonly children?: ReactNode }) => (
      <div aria-label={props.accessibilityLabel}>{props.children}</div>
    ),
  },
  LayoutAnimationConfig: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ height: 844, width: 390, x: 0, y: 0 }),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/page-presence.js", () => ({ useScreenPresence: () => ({ shown: true }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params: object) => ({ name, params, type: "PUSH" }),
  },
  useIsFocused: () => true,
  useNavigation: () => ({
    dispatch: harness.dispatch,
    getState: () => ({ index: 0, routes: [] }),
    goBack: harness.goBack,
    navigate: harness.navigate,
    setOptions: harness.setOptions,
  }),
}));
vi.mock("expo-application", () => ({ nativeApplicationVersion: "1.0.0" }));
vi.mock("../ui/ai-sharing.js", () => import("../../test-support/ai-sharing.js"));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => undefined) }));
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/action-line-mocks.js")).placeholder,
);
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => harness.hostClient),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useHostUserId: () => null,
  useMobileState: () => ({
    selection: { deploymentId, hostClient: harness.hostClient },
  }),
}));
vi.mock("../ui/screen.js", () => ({ useGutter: () => 16 }));
vi.mock("../ui/motion.js", () => ({ appear: undefined, exit: undefined }));
vi.mock("../ui/glass.js", () => ({ useLiquidGlass: () => false }));
vi.mock("../ui/shimmer.js", () => ({
  Shimmer: (props: { readonly active: boolean; readonly children?: ReactNode }) => (
    <span data-shimmer={props.active}>{props.children}</span>
  ),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
  Notice: (props: {
    readonly action?: { readonly label: string; readonly onPress: () => void };
    readonly detail?: string;
    readonly title: string;
  }) => (
    <div role="alert">
      <strong>{props.title}</strong>
      <span>{props.detail}</span>
      {props.action ? <button onClick={props.action.onPress}>{props.action.label}</button> : null}
    </div>
  ),
  PrimaryButton: (props: { readonly label: string; readonly onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
  SecondaryButton: (props: { readonly label: string; readonly onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
  StatusDot: () => null,
  TypingDots: () => null,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => <i data-chat-orb /> }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock("../markdown/markdown.js", () => ({
  Markdown: ({ text }: { readonly text: string }) => <p>{text}</p>,
  PlainProse: ({ text }: { readonly text: string }) => <p>{text}</p>,
}));
vi.mock("../thread/message-hold.js", () => ({
  MessageHold: (props: { children: ReactNode }) => props.children,
  MessageMore: () => null,
}));
vi.mock("../thread/attachment-views.js", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    TranscriptHostClientContext: React.createContext<HostClient | null>(null),
    MessageAttachments: () => null,
  };
});
vi.mock("../thread/task-line.js", async () => ({
  ...(await vi.importActual<typeof import("../thread/task-line.js")>("../thread/task-line.js")),
  TaskCards: () => null,
}));
vi.mock("../thread/computer-use-line.js", () => ({
  ComputerUseLine: () => null,
  KeptComputerStopLine: () => null,
  useComputerLine: () => null,
}));
vi.mock("../thread/thread-pane.js", () => ({ sameThreadHeader: () => false }));
vi.mock("../thread/folded-page.js", () => ({ FoldedPage: () => null }));
vi.mock("../navigation-header.js", () => ({ browserHeaderActions: () => ({}) }));

const { ConversationActivityScreen } = await import("./conversation-activity.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  harness.dispatch.mockReset();
  harness.goBack.mockReset();
  harness.hostClient = null;
  harness.navigate.mockReset();
  harness.setOptions.mockReset();
});

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const base = new MockHostClient({ automations: "absent", latencyMs: 0 }).getSnapshot();
const taskId = ThreadIdSchema.parse(base.threads[0]!.id);
const at = "2026-10-09T10:00:00.000Z";
const later = "2026-10-09T10:05:00.000Z";

let sequence = 0;
function said(body: string, runId: string): MessageEntry {
  sequence += 1;
  return {
    author: { displayName: "Alex", kind: "human", principalId: "user:alex" },
    body,
    createdAt: at,
    id: createId("message"),
    kind: "message",
    messageKind: "input",
    runId,
    sequence: String(sequence),
  };
}
function wrote(body: string, runId: string, createdAt = at): MessageEntry {
  sequence += 1;
  return {
    author: {
      displayName: "Opensteer",
      kind: "agent",
      runId: RunIdSchema.parse(runId),
      threadId: taskId,
    },
    body,
    createdAt,
    id: createId("message"),
    kind: "message",
    messageKind: "assistant",
    runId,
    sequence: String(sequence),
  };
}
function ran(runId: string, change: Partial<RunEntry> = {}): RunEntry {
  return {
    createdAt: at,
    error: null,
    id: `run:${runId}`,
    kind: "run",
    replyMessageId: null,
    runId,
    status: "running",
    ...change,
  };
}
function command(runId: string, line: string, running = false): ToolEntry {
  return withToolStep({
    arguments: { command: line },
    callId: `call-${line}`,
    completedAt: running ? null : at,
    createdAt: at,
    id: `tool:${runId}:${line}`,
    integration: null,
    isError: false,
    kind: "tool",
    output: running ? undefined : { text: "ok" },
    runId,
    state: running ? "running" : "done",
    streamText: "",
    tool: { name: "shell", namespace: "codex" },
  });
}

const runA = createId("run");
const runB = createId("run");
const askA = said("What's on Thursday?", runA);
const thoughtA: ReasoningEntry = {
  completedAt: at,
  createdAt: at,
  id: `reasoning:${runA}:1`,
  kind: "reasoning",
  runId: runA,
  state: "done",
  text: "Thursday has two meetings.",
};
const noteA = wrote("Looking at your calendar first.", runA);
const lookupA = command(runA, "calendar thursday");
const replyA = wrote("Design review with Maya at 2:00.", runA);
const answered: TranscriptEntry[] = [
  askA,
  ran(runA, { replyMessageId: replyA.id, status: "completed" }),
  thoughtA,
  noteA,
  lookupA,
  replyA,
];
const askB = said("Can you draft a note to Maya?", runB);
const preambleB = wrote("Drafting it now.", runB);
const draftingB = command(runB, "draft note", true);
const replying: TranscriptEntry[] = [...answered, askB, ran(runB), preambleB, draftingB];

function snapshotWith(entries: readonly TranscriptEntry[]): TranscriptFixtureSnapshot {
  return {
    ...base,
    connection: "connected",
    inputQueues: {},
    network: "online",
    session: "authenticated",
    transcripts: { ...base.transcripts, [taskId]: [...entries] },
  };
}

function fakeHost(initial: TranscriptFixtureSnapshot) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const client = {
    ...scopedTranscriptFixture(() => snapshot, subscribe),
    getSnapshot: () => snapshot,
    load: vi.fn(async () => undefined),
    refresh: vi.fn(async () => undefined),
    subscribe,
  } as unknown as HostClient;
  Object.assign(client, { connection: testHostConnection(client) });
  harness.hostClient = client;
  return {
    client,
    move(next: TranscriptFixtureSnapshot) {
      snapshot = next;
      act(() => {
        for (const listener of listeners) listener();
      });
    },
  };
}

function render(node: ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

function activity(turnKey?: string, messageId?: string): HTMLElement {
  const params = {
    messageId,
    deploymentId,
    threadId: taskId,
    ...(turnKey === undefined ? {} : { turnKey }),
  };
  return render(<ConversationActivityScreen route={{ params }} />);
}

function press(container: HTMLElement, words: string): void {
  const target = [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === words || candidate.textContent?.includes(words),
  );
  if (!target) throw new Error(`No control for ${words}`);
  act(() => target.click());
}

describe("Run details", () => {
  it("mounts an early linked message in a long trace", () => {
    fakeHost(
      snapshotWith([
        ...answered.slice(0, -1),
        ...Array.from({ length: 35 }, (_, i) => wrote(`Later ${i}`, runA)),
        replyA,
      ]),
    );
    const container = activity(`turn:run:${runA}`, noteA.id);
    expect(container.textContent).toContain(noteA.body);
    expect(container.textContent).toContain("Later 34");
  });

  it("opens the exact browser tab used by this reply even when another tab is viewed", () => {
    // The page this reply used, beside another the person is looking at.
    const tabs = tabStoreFixture([
      tabFixture({ tabId: TabIdSchema.parse("viewed-tab"), title: "Other page" }),
      tabFixture({
        tabId: TabIdSchema.parse("used-tab"),
        title: "Research",
        url: "https://research.test/",
      }),
    ]);
    const browserUses = [
      {
        sessionId: "exact-browser",
        threadId: taskId,
        runId: runA,
        tabId: "used-tab",
        firstUsedAt: at,
        lastUsedAt: at,
        pageTitle: "Research",
        pageSite: "https://research.test",
      },
    ];
    fakeHost({ ...snapshotWith(answered), tabs, browserUses });
    const sheet = activity(`turn:run:${runA}`);
    press(sheet, "Research, research.test");
    // The sheet closes first, so the page opens over the conversation rather than inside it.
    expect(harness.goBack).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledWith({
      name: "WorkspaceBrowser",
      params: { deploymentId, tabId: "used-tab", threadId: taskId },
      type: "PUSH",
    });
  });

  it("opens on the reply being written and stays with it as it finishes", () => {
    const host = fakeHost(snapshotWith(replying));
    const sheet = activity();

    expect(sheet.textContent).toContain("Run details");
    expect(sheet.textContent).toContain("Now");
    expect(sheet.textContent).toContain(preambleB.body);
    expect(sheet.textContent).toContain("draft note");
    expect(sheet.textContent).not.toContain(noteA.body);
    expect(sheet.textContent).not.toContain(thoughtA.text);

    const replyB = wrote("Here is the note for Maya.", runB, later);
    host.move(
      snapshotWith([
        ...answered,
        askB,
        ran(runB, { replyMessageId: replyB.id, status: "completed" }),
        preambleB,
        { ...draftingB, completedAt: later, output: { text: "ok" }, state: "done" },
        replyB,
      ]),
    );
    expect(sheet.textContent).not.toContain("Now");
    expect(sheet.textContent).toContain(preambleB.body);
    expect(sheet.textContent).toContain("draft note");
    // The reply is the conversation's; Run details are what led to it.
    expect(sheet.textContent).not.toContain(replyB.body);
  });

  it("shows the reply it was opened from, and only that reply's steps", () => {
    fakeHost(snapshotWith(replying));
    const sheet = activity(`turn:run:${runA}`);

    expect(sheet.textContent).toContain(noteA.body);
    expect(sheet.textContent).toContain("calendar thursday");
    expect(sheet.textContent).not.toContain(replyA.body);
    expect(sheet.textContent).not.toContain(preambleB.body);
    expect(sheet.textContent).not.toContain("Now");
  });

  it("opens one step in full over the conversation, closing itself first", () => {
    fakeHost(snapshotWith(answered));
    const sheet = activity(`turn:run:${runA}`);

    press(sheet, "calendar thursday");
    // Never a sheet over this sheet: it closes, then the step opens where it was.
    expect(harness.navigate).not.toHaveBeenCalled();
    expect(harness.goBack).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "ThreadStep",
      params: { deploymentId, entryId: lookupA.id, threadId: taskId },
      type: "PUSH",
    });
    expect(harness.goBack.mock.invocationCallOrder[0]).toBeLessThan(
      harness.dispatch.mock.invocationCallOrder[0]!,
    );
  });

  it("draws the sheets' one bar, with when the reply was, and closes from it", () => {
    fakeHost(snapshotWith(answered));
    const sheet = activity(`turn:run:${runA}`);
    const close = [...sheet.querySelectorAll("button")].filter(
      (each) => each.getAttribute("aria-label") === "Close",
    );
    expect(close).toHaveLength(1);
    expect(sheet.textContent).toContain("Run details");
    press(sheet, "Close");
    expect(harness.goBack).toHaveBeenCalledOnce();
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it("says so, with a way out, when that reply is no longer loaded", () => {
    fakeHost(snapshotWith(answered));
    const sheet = activity("turn:gone");

    expect(sheet.querySelector('[role="alert"]')?.textContent).toContain(
      "These run details can't be shown",
    );
    press(sheet, "Close");
    expect(harness.goBack).toHaveBeenCalled();
  });

  it("waits for a connection for run details it does not hold, and keeps the ones it does", () => {
    const away = { connection: "offline", network: "offline" } as const;
    const host = fakeHost({ ...snapshotWith([]), ...away });
    const sheet = activity(`turn:run:${runA}`);
    expect(sheet.querySelector('[data-testid="connection-gate"]')?.textContent).toContain(
      "aren't saved on this phone",
    );
    expect(sheet.textContent).not.toContain("can't be shown");
    press(sheet, "Close");
    expect(harness.goBack).toHaveBeenCalledOnce();
    host.move(snapshotWith(answered));
    expect(sheet.querySelector('[data-testid="connection-gate"]')).toBeNull();
    const shown = sheet.textContent;
    expect(shown).toContain("Run details");
    host.move({ ...snapshotWith(answered), ...away });
    expect(sheet.querySelector('[data-testid="connection-gate"]')).toBeNull();
  });

  it("stays on a reply a message joined while the reply's next step arrives", () => {
    const runC = createId("run");
    const askC = said("Plan the trip to Lisbon", runC);
    const looked: ReasoningEntry = { ...thoughtA, id: `reasoning:${runC}:1`, runId: runC };
    const moreC = said("Also book the hotel", runC);
    const joined: TranscriptEntry[] = [...answered, askC, ran(runC), looked, moreC];
    const host = fakeHost(snapshotWith(joined));
    // What a link to a step said before the message hands over: the turn it was said in.
    const sheet = activity(`turn:run:${runC}`);
    expect(sheet.textContent).toContain("Now");
    expect(sheet.querySelector('[role="alert"]')).toBeNull();

    // The step under way is what the live row says.
    const compared = command(runC, "compare hotels", true);
    host.move(snapshotWith([...joined, compared]));
    expect(sheet.querySelector('[role="alert"]')).toBeNull();
    expect(sheet.textContent).toContain("Now");
    expect(sheet.textContent).toContain("compare hotels");
  });

  it("says there is nothing yet before Opensteer has done anything", () => {
    fakeHost(snapshotWith([]));
    const sheet = activity();

    expect(sheet.textContent).toContain("Nothing yet");
    expect(sheet.querySelector('[role="alert"]')).toBeNull();
  });

  it("finds a Run a link named in history, extending earlier transcript through it first", async () => {
    // The conversation holds only its newest reply; the linked Run is older than what is loaded.
    const host = fakeHost(snapshotWith(replying.slice(answered.length)));
    let loaded = () => undefined as void;
    const earlier = vi.fn(
      (_threadId: string, _options?: { readonly throughItemId?: string }) =>
        new Promise<boolean>((resolve) => (loaded = () => resolve(true))),
    );
    Object.assign(host.client, {
      loadEarlierTranscript: earlier,
      observeThread: () => () => undefined,
    });
    const sheet = render(
      <ConversationActivityScreen
        route={{
          params: { anchorMessageId: askA.id, deploymentId, runId: runA, threadId: taskId },
        }}
      />,
    );
    expect(earlier).toHaveBeenCalledWith(taskId, { throughItemId: askA.id });
    expect(sheet.querySelector('[aria-label="Not loaded yet"]')).not.toBeNull();
    host.move(snapshotWith(replying));
    await act(async () => loaded());
    expect(sheet.textContent).toContain(noteA.body);
    expect(sheet.textContent).not.toContain(preambleB.body);
  });

  it("says a linked Run isn't available once the Host has nothing around it", async () => {
    const host = fakeHost(snapshotWith(replying.slice(answered.length)));
    Object.assign(host.client, {
      loadEarlierTranscript: async () => true,
      observeThread: () => () => undefined,
    });
    const sheet = render(
      <ConversationActivityScreen
        route={{
          params: { anchorMessageId: askA.id, deploymentId, runId: runA, threadId: taskId },
        }}
      />,
    );
    await act(async () => undefined);
    expect(sheet.textContent).toContain("This isn't available");
    // One way out: the sheet's own Close, never a second Back under it.
    expect(
      [...sheet.querySelectorAll("button")].map(
        (each) => each.getAttribute("aria-label") ?? each.textContent,
      ),
    ).toEqual(["Close"]);
    press(sheet, "Close");
    expect(harness.goBack).toHaveBeenCalledOnce();
  });
});
