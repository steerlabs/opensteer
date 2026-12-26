// @vitest-environment happy-dom

import type { HostClient, TranscriptFixtureSnapshot, NodeEntry } from "@opensteer/client/host";
import { MockHostClient, type MockSubagentScene } from "@opensteer/client/mock";
import { scopedTranscriptFixture } from "@opensteer/client/test-support";
import { createId, ThreadIdSchema } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testHostConnection } from "@opensteer/client/test-support";

/*
 * Running now on a phone: a capsule over the composer while anything works
 * for the conversation, opening a sheet that lists each one. What can go
 * wrong: the capsule stays after the last one settles, or appears with
 * nothing running; the sheet offers Stop where the engine can't stop one, or
 * on a question; a row opens inside the sheet instead of over the
 * conversation; the sheet stays open and empty once nothing runs; the sheet's
 * one way out differs between iOS and Android; a task the conversation
 * handed out has no row because no Run of its own handed it out, or a task
 * that needs the reader is listed below one that does not, or the capsule
 * does not say one needs the reader.
 */

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  goBack: vi.fn(),
  hostClient: null as HostClient | null,
  os: "ios" as "ios" | "android",
}));

vi.mock("../ui/page-presence.js", () => ({ useScreenPresence: () => ({ shown: true }) }));
vi.mock("./settings/engine-mark.js", () => ({
  EngineMark: ({ driverKind }: { driverKind: string }) => <i data-engine={driverKind} />,
}));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => <i data-task-mark /> }));
vi.mock("react-native", () => {
  type Children = { readonly children?: ReactNode };
  return {
    ActivityIndicator: () => <i data-spinner />,
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
    Alert: { alert: vi.fn() },
    FlatList: (props: {
      readonly data: readonly unknown[];
      readonly keyExtractor: (item: never) => string;
      readonly ListFooterComponent?: ReactNode;
      readonly ListHeaderComponent?: ReactNode;
      readonly renderItem: (info: { item: never; index: number }) => ReactNode;
    }) => (
      <div>
        {props.ListHeaderComponent}
        {props.data.map((item, index) => (
          <div key={props.keyExtractor(item as never)}>
            {props.renderItem({ index, item: item as never })}
          </div>
        ))}
        {props.ListFooterComponent}
      </div>
    ),
    Keyboard: { dismiss: vi.fn() },
    get Platform() {
      return { OS: harness.os };
    },
    Pressable: (props: {
      readonly accessibilityLabel?: string;
      readonly children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
      readonly onPress?: () => void;
    }) => (
      <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
        {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
      </button>
    ),
    StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
    View: (
      props: Children & {
        readonly accessibilityLabel?: string;
        readonly accessibilityRole?: string;
      },
    ) => (
      <div aria-label={props.accessibilityLabel} role={props.accessibilityRole}>
        {props.children}
      </div>
    ),
    useWindowDimensions: () => ({ fontScale: 1, height: 844, width: 390 }),
  };
});
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
  LayoutAnimationConfig: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("../ui/motion.js", () => ({ appear: undefined, enter: undefined, exit: undefined }));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
  StatusDot: (props: { readonly tone: string }) => <i data-dot={props.tone} />,
  monoFontFamily: "monospace",
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
// The shimmer's veil is drawn with react-native-svg, which these tests do not load.
vi.mock("../ui/shimmer.js", () => ({
  Shimmer: (props: { readonly active: boolean; readonly children?: ReactNode }) => (
    <span data-shimmer={props.active}>{props.children}</span>
  ),
}));
vi.mock("../ui/glass.js", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useLiquidGlass: () => harness.os === "ios",
}));
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => false }));
vi.mock("../ui/composer-editor.js", () => ({ dismissKeyboard: vi.fn() }));
vi.mock("../ui/action-review.js", () => ({ ActionReviewSheet: () => null }));
vi.mock("../ui/action-line.js", () => ({
  ActionLine: ({ line }: { readonly line: { readonly text: string } }) => <p>{line.text}</p>,
}));
vi.mock("../screens/deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => harness.hostClient),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId, hostClient: harness.hostClient } }),
}));
vi.mock("../ui/screen.js", () => ({ useGutter: () => 16 }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  StackActions: { push: (name: string, params: object) => ({ name, params, type: "PUSH" }) },
  useNavigation: () => ({
    dispatch: harness.dispatch,
    goBack: harness.goBack,
    isFocused: () => true,
  }),
}));

const deploymentId = "deployment_running_now";
const { RunningNowCapsule } = await import("./running-now.js");
const { RunningNowScreen } = await import("../screens/running-now.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  harness.dispatch.mockReset();
  harness.goBack.mockReset();
  harness.os = "ios";
});

/** A scene's conversation on a Host the test moves by hand. */
async function scene(name: MockSubagentScene) {
  const client = new MockHostClient({ latencyMs: 0, places: "absent", subagents: name });
  clients.push(client);
  await client.load();
  let current: TranscriptFixtureSnapshot = { ...client.getSnapshot(), connection: "connected" };
  const thread = current.threads.find(({ title }) => title === "Fix checkout on mobile")!;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const hostClient = {
    ...client,
    ...scopedTranscriptFixture(() => current, subscribe),
    getSnapshot: () => current,
    subscribe,
  } as unknown as HostClient;
  Object.assign(hostClient, { connection: testHostConnection(hostClient) });
  harness.hostClient = hostClient;
  const move = (next: TranscriptFixtureSnapshot) => {
    current = next;
    act(() => {
      for (const listener of listeners) listener();
    });
  };
  /** Every subagent settles: nothing runs any more. */
  const settle = () =>
    move({
      ...current,
      transcripts: {
        ...current.transcripts,
        [thread.id]: (current.transcripts[thread.id] ?? []).map((entry) =>
          entry.kind === "node" && entry.status === "running"
            ? ({ ...entry, completedAt: entry.createdAt, status: "completed" } satisfies NodeEntry)
            : entry,
        ),
      },
    });
  const node = (title: string) =>
    (current.transcripts[thread.id] ?? []).find(
      (entry): entry is NodeEntry => entry.kind === "node" && entry.title === title,
    )!;
  return { hostClient, move, node, settle, snapshot: () => current, threadId: thread.id };
}

/**
 * The mock Host's conversation that handed out a task, "Book a table for
 * Friday", which waits on the reader's answer: on a Host the test moves by hand.
 */
async function handedOut() {
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  await client.load();
  let current: TranscriptFixtureSnapshot = { ...client.getSnapshot(), connection: "connected" };
  const threadId = "thr_00000000-0000-4000-8000-000000000001";
  const task = Object.values(current.assignments).find(
    ({ parentThreadId, status }) => parentThreadId === threadId && status === "open",
  )!;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const hostClient = {
    ...client,
    ...scopedTranscriptFixture(() => current, subscribe),
    getSnapshot: () => current,
    subscribe,
  } as unknown as HostClient;
  Object.assign(hostClient, { connection: testHostConnection(hostClient) });
  harness.hostClient = hostClient;
  const move = (next: TranscriptFixtureSnapshot) => {
    current = next;
    act(() => {
      for (const listener of listeners) listener();
    });
  };
  return { hostClient, move, snapshot: () => current, task, threadId };
}

function render(element: ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(element));
  return container;
}

const labels = (container: HTMLElement) =>
  [...container.querySelectorAll("button[aria-label]")].map((button) =>
    button.getAttribute("aria-label")!,
  );

describe("Running now on a phone", () => {
  it("stands over the composer only while something runs, and opens the list", async () => {
    const { hostClient, settle, threadId } = await scene("three");
    const onOpen = vi.fn();
    const container = render(
      <RunningNowCapsule
        hostClient={hostClient}
        observed
        onOpen={onOpen}
        reachable
        threadId={threadId}
      />,
    );
    const capsule = container.querySelector<HTMLButtonElement>("button")!;
    expect(capsule.getAttribute("aria-label")).toBe(
      "Running now: 2 subagents working. Show the list",
    );
    act(() => capsule.click());
    expect(onOpen).toHaveBeenCalledOnce();
    settle();
    expect(container.querySelector("button")).toBeNull();
  });

  it("holds no subscription while its pane is stacked out of sight", async () => {
    const { hostClient, threadId } = await scene("three");
    const observe = vi.spyOn(hostClient, "observeThread");
    const container = render(
      <RunningNowCapsule
        hostClient={hostClient}
        observed={false}
        onOpen={() => undefined}
        reachable
        threadId={threadId}
      />,
    );
    expect(observe).not.toHaveBeenCalled();
    expect(container.querySelector("button")).not.toBeNull();
  });

  it("leaves a question to the task, and never offers Stop on one", async () => {
    const { hostClient, threadId } = await scene("needs");
    const capsule = render(
      <RunningNowCapsule
        hostClient={hostClient}
        observed
        onOpen={() => undefined}
        reachable
        threadId={threadId}
      />,
    );
    expect(labels(capsule)[0]).toMatch(/^Running now: \d subagents, 1 working/u);
    const sheet = render(<RunningNowScreen route={{ params: { deploymentId, threadId } }} />);
    const audit = labels(sheet).find((label) => label.startsWith("Subagent Audit mobile CSS"))!;
    expect(audit).toMatch(/, Asking, /u);
    expect(sheet.textContent).toContain("Waiting for your answer");
    expect(sheet.textContent).not.toContain("Change the shared Button");
    expect(labels(sheet)).not.toContain(
      "Stop Audit mobile CSS for every breakpoint across cart, checkout and the order summary drawer",
    );
  });

  it("lists each one with Stop where its engine allows, opening it over the conversation", async () => {
    const { node, threadId } = await scene("three");
    const container = render(<RunningNowScreen route={{ params: { deploymentId, threadId } }} />);
    const rows = labels(container).filter((label) => label.startsWith("Subagent "));
    expect(rows.map((label) => /^Subagent (.+), Working, /u.exec(label)?.[1])).toEqual([
      "Trace the payment flow",
      "Audit mobile CSS for every breakpoint across cart, checkout and the order summary drawer",
    ]);
    expect(labels(container)).toContain("Stop Trace the payment flow");
    expect(container.textContent).toContain("Checking the Stripe confirm call");
    act(() =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${rows[0]}"]`)!.click(),
    );
    expect(harness.goBack).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "Subagent",
      params: { deploymentId, nodeId: node("Trace the payment flow").nodeId, threadId },
      type: "PUSH",
    });
  });

  it("shows the latest output of what outlived a reply, and stops it", async () => {
    const { hostClient, move, snapshot, threadId } = await scene("finished");
    const stopBackgroundWork = vi.fn(async () => undefined);
    Object.assign(hostClient, {
      readBackgroundWork: async () => new Map([["server", "ready\n"]]),
      stopBackgroundWork,
    });
    const leave = (stopping?: true) =>
      move({
        ...snapshot(),
        threads: snapshot().threads.map((thread) =>
          thread.id === threadId
            ? {
                ...thread,
                backgroundWork: {
                  items: [{ id: "server", kind: "command", label: "npm run dev" }],
                  ...(stopping ? { stopping } : {}),
                },
              }
            : thread,
        ),
      });
    leave();
    const container = render(<RunningNowScreen route={{ params: { deploymentId, threadId } }} />);
    const press = (name: string) =>
      act(async () =>
        container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click(),
      );
    expect(container.textContent).not.toContain("ready");
    await press("Command npm run dev, running in the background");
    await vi.waitFor(() => expect(container.textContent).toContain("ready"));
    await press("Stop");
    expect(stopBackgroundWork).toHaveBeenCalledExactlyOnceWith(threadId);
    leave(true);
    expect(labels(container)).toContain("Command npm run dev, stopping");
  });

  it("closes itself once nothing runs", async () => {
    const { settle, threadId } = await scene("three");
    render(<RunningNowScreen route={{ params: { deploymentId, threadId } }} />);
    expect(harness.goBack).not.toHaveBeenCalled();
    settle();
    expect(harness.goBack).toHaveBeenCalledOnce();
  });

  it("has one title and the same Close on iOS and Android", async () => {
    const { threadId } = await scene("three");
    for (const os of ["ios", "android"] as const) {
      harness.os = os;
      harness.goBack.mockReset();
      const sheet = render(<RunningNowScreen route={{ params: { deploymentId, threadId } }} />);
      expect(sheet.querySelectorAll('[role="header"]')).toHaveLength(1);
      expect(sheet.querySelector('[role="header"]')?.textContent).toBe("Running now");
      expect(sheet.textContent).not.toContain("Done");
      const close = sheet.querySelectorAll<HTMLButtonElement>('button[aria-label="Close"]');
      expect(close).toHaveLength(1);
      act(() => close[0]!.click());
      expect(harness.goBack).toHaveBeenCalledOnce();
    }
  });

  it("lists a task an automation of the conversation handed out, where it was handed out, and says it asks", async () => {
    const { hostClient, move, snapshot, task, threadId } = await handedOut();
    const other = snapshot().threads.find(({ title }) => title === "Review storage integration")!;
    // A task its Run handed out and one an automation did: Running now's own model lists only the first.
    const working = createId("delegation");
    move({
      ...snapshot(),
      assignments: {
        ...snapshot().assignments,
        [task.id]: { ...task, origin: "trigger" },
        [working]: {
          ...task,
          id: working,
          currentRunStatus: "running",
          workerThread: {
            ...task.workerThread,
            id: ThreadIdSchema.parse(other.id),
            pendingRequests: 0,
            title: other.title,
          },
        },
      },
    });
    const capsule = render(
      <RunningNowCapsule
        hostClient={hostClient}
        observed
        onOpen={() => undefined}
        reachable
        threadId={threadId}
      />,
    );
    expect(labels(capsule)[0]).toBe("Running now: 2 tasks, 1 working. Show the list");
    const sheet = render(<RunningNowScreen route={{ params: { deploymentId, threadId } }} />);
    const tasks = labels(sheet).filter((label) => label.startsWith("Task "));
    expect(tasks.map((label) => label.split(",").slice(0, 2).join(","))).toEqual([
      `Task ${other.title}, Working`,
      "Task Book a table for Friday, Asking",
    ]);
    act(() => sheet.querySelector<HTMLButtonElement>(`button[aria-label="${tasks[1]}"]`)!.click());
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "Thread",
      params: { deploymentId, threadId: task.workerThread.id },
      type: "PUSH",
    });
  });

  it("lists a task the reader paused as paused, and leaves once it settles", async () => {
    const { hostClient, move, snapshot, task, threadId } = await handedOut();
    move({
      ...snapshot(),
      assignments: {
        ...snapshot().assignments,
        [task.id]: {
          ...task,
          currentRunStatus: "interrupted",
          workerThread: { ...task.workerThread, pendingRequests: 0 },
        },
      },
      waitingRequests: [],
    });
    const capsule = render(
      <RunningNowCapsule
        hostClient={hostClient}
        observed
        onOpen={() => undefined}
        reachable
        threadId={threadId}
      />,
    );
    expect(labels(capsule)[0]).toBe("Running now: 1 task, 1 paused. Show the list");
    move({
      ...snapshot(),
      assignments: {
        ...snapshot().assignments,
        [task.id]: { ...task, finishedAt: new Date().toISOString(), status: "completed" },
      },
    });
    expect(capsule.querySelector("button")).toBeNull();
  });

  it("says what was last known, with no Stop, while the computer is out of reach", async () => {
    const { move, snapshot, threadId } = await scene("three");
    move({ ...snapshot(), connection: "offline" });
    const container = render(<RunningNowScreen route={{ params: { deploymentId, threadId } }} />);
    expect(container.textContent).toContain("Last known");
    expect(labels(container).filter((label) => label.startsWith("Stop "))).toEqual([]);
  });
});
