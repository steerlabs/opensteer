// @vitest-environment happy-dom

import { act, type ReactNode, type Ref } from "react";
import { AccessibilityInfo, Platform } from "react-native";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AssignmentIdSchema,
  WaitingRequestSchema,
  createId,
  type AssignmentSummary,
  type WaitingRequest,
} from "@opensteer/core";
import {
  conversationSubagents,
  type AssignmentEntry,
  type TranscriptFixtureSnapshot,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";

/** The menus opened without a touch of their own (`show()`), by the choices they hold. */
const shownMenus = vi.hoisted(() => [] as string[]);

vi.mock("../ui/page-presence.js", () => ({ useScreenPresence: () => ({ shown: true }) }));
vi.mock("./settings/engine-mark.js", () => ({ EngineMark: () => null }));
vi.mock("react-native", () => {
  type Children = { readonly children?: ReactNode };
  return {
    Platform: { OS: "ios", Version: "26" },
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    Alert: { alert: vi.fn() },
    FlatList: () => null,
    useWindowDimensions: () => ({ fontScale: 1, height: 844, scale: 3, width: 390 }),
    Pressable: (
      props: Children & {
        readonly accessibilityActions?: readonly { name: string; label: string }[];
        readonly accessibilityLabel?: string;
        readonly accessibilityState?: { readonly expanded?: boolean };
        readonly onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
        readonly onLongPress?: () => void;
        readonly onPress?: () => void;
      },
    ) => (
      <button
        aria-expanded={props.accessibilityState?.expanded}
        aria-label={props.accessibilityLabel}
        data-stop-action={props.accessibilityActions?.find(({ name }) => name === "stop")?.label}
        onClick={props.onPress}
        onKeyDown={({ key }) => {
          if (props.accessibilityActions?.some(({ name }) => name === key))
            props.onAccessibilityAction?.({ nativeEvent: { actionName: key } });
        }}
        // A hold, as a test can fire one.
        onContextMenu={props.onLongPress}
      >
        {props.children}
      </button>
    ),
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    View: ({ children }: Children) => <div>{children}</div>,
  };
});
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div> },
  LayoutAnimationConfig: ({ children }: { readonly children?: ReactNode }) => <>{children}</>,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ height: 844, width: 390, x: 0, y: 0 }),
}));
vi.mock("../ui/motion.js", () => ({
  appear: undefined,
  enter: undefined,
  exit: undefined,
  move: undefined,
}));
vi.mock("@expo/ui/community/menu", async () => {
  const { useImperativeHandle } = await import("react");
  return {
    MenuView: (props: {
      readonly children?: ReactNode;
      readonly actions: readonly { id: string; title: string }[];
      readonly onPressAction?: (event: { nativeEvent: { event: string } }) => void;
      readonly ref?: Ref<{ show(): void }>;
    }) => {
      useImperativeHandle(props.ref, () => ({
        show: () => shownMenus.push(props.actions.map((action) => action.id).join(",")),
      }));
      return (
        <div>
          {props.children}
          {props.actions.map((action) => (
            <button
              data-menu-action={action.id}
              key={action.id}
              onClick={() => props.onPressAction?.({ nativeEvent: { event: action.id } })}
            >
              {action.title}
            </button>
          ))}
        </div>
      );
    },
  };
});
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
  SecondaryButton: (props: { label: string; onPress: () => void; tone?: string }) => (
    <button data-confirm={props.tone === "danger" || undefined} onClick={props.onPress}>
      {props.label}
    </button>
  ),
  monoFontFamily: "monospace",
  StatusDot: (props: {
    readonly live?: boolean;
    readonly ring?: boolean;
    readonly size?: number;
    readonly tone: string;
  }) => (
    <i
      data-dot={props.tone}
      data-live={props.live === true}
      data-ring={props.ring === true}
      data-size={props.size}
    />
  ),
}));
vi.mock("../ui/sheet.js", () => ({
  Sheet: (props: { title: string; children: ReactNode }) => (
    <section role="dialog">
      <h2>{props.title}</h2>
      {props.children}
    </section>
  ),
}));
vi.mock("../ui/action-line.js", () => ({
  ActionLine: ({ line }: { readonly line: { readonly text: string } }) => <p>{line.text}</p>,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
// The shimmer's veil is drawn with react-native-svg, which these tests do not load.
vi.mock("../ui/shimmer.js", () => ({
  Shimmer: (props: { readonly active: boolean; readonly children?: ReactNode }) => (
    <span data-shimmer={props.active}>{props.children}</span>
  ),
}));
vi.mock("../ui/task-mark.js", () => ({
  TaskMark: ({ mark }: { readonly mark: { icon: string } }) => <i data-task-icon={mark.icon} />,
}));

const { TaskCards, TaskScopeContext } = await import("./task-line.js");
const { AgentRow, AgentScopeProvider } = await import("./subagent-rows.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  shownMenus.length = 0;
  Object.assign(Platform, { OS: "ios" });
});

/** The Host's tasks with `tasks` in place of its first, and `waiting` on the reader. */
async function linesFor(
  tasks: (seeded: AssignmentSummary) => readonly AssignmentSummary[],
  waiting: (
    client: MockHostClient,
    tasks: readonly AssignmentSummary[],
  ) => WaitingRequest[] = () => [],
) {
  const client = new MockHostClient({ latencyMs: 0 });
  clients.push(client);
  await client.load();
  const base = client.getSnapshot();
  const seeded = Object.values(base.assignments).find(({ status }) => status === "open")!;
  const made = tasks(seeded);
  const snapshot: TranscriptFixtureSnapshot = {
    ...base,
    assignments: Object.fromEntries(made.map((assignment) => [assignment.id, assignment])),
    connection: "connected",
    waitingRequests: waiting(client, made),
  };
  const read = vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot);
  // The Host moving a task on: the next summary, told to whoever reads it.
  const listeners = new Set<() => void>();
  const subscribe = client.subscribe.bind(client);
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    const unsubscribe = subscribe(listener);
    return () => {
      listeners.delete(listener);
      unsubscribe();
    };
  });
  let current = snapshot;
  const update = (changed: AssignmentSummary) => {
    current = { ...current, assignments: { ...current.assignments, [changed.id]: changed } };
    read.mockReturnValue(current);
    for (const listener of listeners) listener();
  };
  const onViewWork = vi.fn();
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  roots.push(root);
  const entries: AssignmentEntry[] = made.map((assignment) => ({
    assignment,
    createdAt: assignment.createdAt,
    id: `assignment:${assignment.id}`,
    kind: "assignment",
    runId: "run_turn",
  }));
  await act(async () =>
    root.render(
      <TaskScopeContext
        value={{
          focused: true,
          hostClient: client,
          onOpenSubagent: () => undefined,
          onViewWork,
          threadId: made[0]!.parentThreadId,
        }}
      >
        <TaskCards entries={entries} live />
      </TaskScopeContext>,
    ),
  );
  return { client, node, onViewWork, tasks: made, update };
}

function variant(
  seeded: AssignmentSummary,
  index: number,
  change: Partial<AssignmentSummary>,
): AssignmentSummary {
  return {
    ...seeded,
    id: index === 0 ? seeded.id : AssignmentIdSchema.parse(createId("delegation")),
    // Nothing asked of anybody unless a test says so.
    workerThread: { ...seeded.workerThread, pendingRequests: 0 },
    ...change,
  };
}

const settled = (status: AssignmentSummary["status"]): Partial<AssignmentSummary> => ({
  currentRunStatus: status === "failed" ? "failed" : "completed",
  finishedAt: "2026-10-25T10:05:00Z",
  status,
});

function asking(client: MockHostClient, task: AssignmentSummary, title: string): WaitingRequest {
  const pending = Object.values(client.getSnapshot().requests)
    .flat()
    .find((request) => request.status === "pending")!;
  return WaitingRequestSchema.parse({
    assignments: [
      {
        id: task.id,
        parentThreadId: task.parentThreadId,
        workerThread: { id: task.workerThread.id, title: task.workerThread.title },
      },
    ],
    request: {
      ...pending,
      originatingThreadId: task.workerThread.id,
      presentation: { ...pending.presentation, title },
    },
  });
}

const card = (node: HTMLElement) =>
  node.querySelector<HTMLButtonElement>('button[aria-label$="Open the task"]')!;

it.each(["ios", "android"])(
  "reviews the named subagent directly on a hold or accessible Stop on %s",
  async (os) => {
    Object.assign(Platform, { OS: os });
    const client = new MockHostClient({ latencyMs: 0, places: "absent" });
    clients.push(client);
    await client.load();
    const snapshot = client.getSnapshot();
    const thread = snapshot.threads.find(({ title }) => title === "Subagents everywhere")!;
    const { now, earlier } = conversationSubagents(snapshot, thread.id);
    const working = now.find(({ title }) => title === "Trace the client")!;
    const finished = earlier.find(({ title }) => title === "Inspect the contract")!;
    const stop = vi.spyOn(client, "stopNode").mockResolvedValue(undefined);
    const onOpen = vi.fn();
    const node = document.createElement("div");
    document.body.append(node);
    const root = createRoot(node);
    roots.push(root);
    await act(async () =>
      root.render(
        <AgentScopeProvider value={{ hostClient: client, onOpen }}>
          <AgentRow card={working} />
          <AgentRow card={finished} />
        </AgentScopeProvider>,
      ),
    );
    const row = (title: string) =>
      node.querySelector<HTMLButtonElement>(`button[aria-label^="Subagent ${title},"]`)!;
    const hold = (title: string) =>
      act(() => {
        row(title).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      });
    const title = () => node.querySelector('[role="dialog"] h2')?.textContent;
    expect(row(finished.title).hasAttribute("data-stop-action")).toBe(false);
    hold(finished.title);
    expect(title()).toBeUndefined();
    act(() => row(working.title).click());
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ nodeId: working.nodeId }),
    );
    hold(working.title);
    expect(shownMenus).toEqual([]);
    expect(node.querySelector("[data-menu-action]")).toBeNull();
    expect(title()).toBe("Stop Trace the client?");
    expect(stop).not.toHaveBeenCalled();
    const cancel = node.querySelector<HTMLButtonElement>('[role="dialog"] button')!;
    expect(cancel.textContent).toBe("Keep working");
    act(() => cancel.click());
    expect(title()).toBeUndefined();
    expect(row(working.title).dataset.stopAction).toBe("Stop subagent");
    act(() => {
      const action = new KeyboardEvent("keydown", { key: "stop", bubbles: true });
      row(working.title).dispatchEvent(action);
    });
    expect(title()).toBe("Stop Trace the client?");
    expect(stop).not.toHaveBeenCalled();
    const confirm = node.querySelector<HTMLButtonElement>("[data-confirm]")!;
    expect(confirm.textContent).toBe("Stop subagent");
    await act(async () => confirm.click());
    expect(stop).toHaveBeenCalledExactlyOnceWith(thread.id, working.nodeId);
    expect(onOpen).toHaveBeenCalledOnce();
  },
);

// Ways a task's row can fail on a phone: two states read alike or by colour
// alone, its dot moves (a dot is state; only live words move in a transcript),
// a lone row stops saying it is a task, or a tap no longer opens the task.
describe("a task's row on a phone", () => {
  it.each([
    ["working", { currentRunStatus: "running" as const }, "Working", "ember", false],
    ["done", settled("completed"), "Finished", null, false],
    ["failed", settled("failed"), "Couldn’t finish", "red", false],
    ["stopped", settled("cancelled"), "Stopped", null, false],
  ] as const)(
    "reads a %s task by its word and dot, and opens it",
    async (_, change, word, dot, live) => {
      const { node, onViewWork, tasks } = await linesFor((seeded) => [variant(seeded, 0, change)]);
      const open = card(node);
      expect(open.getAttribute("aria-label")).toMatch(
        new RegExp(
          `^Task ${tasks[0]!.workerThread.title}, Your agent, ${word}, .+\\. Open the task$`,
          "u",
        ),
      );
      expect(open.textContent).toContain("Task · ");
      const shown = open.querySelector<HTMLElement>("[data-dot]");
      expect(shown === null ? null : [shown.dataset.dot, shown.dataset.live]).toEqual(
        dot === null ? null : [dot, String(live)],
      );
      await act(async () => open.click());
      expect(onViewWork).toHaveBeenCalledExactlyOnceWith(tasks[0]!.workerThread.id);
    },
  );

  // A question has one place, the Request panel: the row only points at it.
  it("says it asked a question without repeating the question", async () => {
    const { node } = await linesFor(
      (seeded) => [variant(seeded, 0, { currentRunStatus: "waiting" })],
      (client, [task]) => [asking(client, task!, "Book the 7:00 PM table at Adda?")],
    );
    const open = card(node);
    expect(open.querySelector<HTMLElement>("[data-dot]")?.dataset.dot).toBe("amber");
    expect(open.textContent).toContain("Asked you a question");
    expect(open.textContent).not.toContain("Book the 7:00 PM table at Adda?");
  });

  it("stops an open task from its long-press menu, after asking", async () => {
    const { client, node, tasks } = await linesFor((seeded) => [
      variant(seeded, 0, { currentRunStatus: "running" }),
    ]);
    const cancel = vi
      .spyOn(client, "cancelAssignment")
      .mockResolvedValue({ ...tasks[0]!, status: "cancelled" });
    await act(async () =>
      node.querySelector<HTMLButtonElement>('[data-menu-action="stop"]')!.click(),
    );
    expect(cancel).not.toHaveBeenCalled();
    await act(async () => node.querySelector<HTMLButtonElement>("[data-confirm]")!.click());
    expect(cancel).toHaveBeenCalledExactlyOnceWith(tasks[0]!.id);
  });

  it("opens the task's menu from a hold on its row on Android, where the row takes the touch", async () => {
    Object.assign(Platform, { OS: "android" });
    const { node } = await linesFor((seeded) => [
      variant(seeded, 0, { currentRunStatus: "running" }),
    ]);
    await act(async () =>
      card(node).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
    );
    expect(shownMenus).toEqual(["open,stop"]);
    expect(card(node).dataset.stopAction).toBe("Stop task");
  });

  it("leaves a hold on the row to iOS's own context menu", async () => {
    const { node } = await linesFor((seeded) => [
      variant(seeded, 0, { currentRunStatus: "running" }),
    ]);
    await act(async () =>
      card(node).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
    );
    expect(shownMenus).toEqual([]);
    expect(card(node).dataset.stopAction).toBe("Stop task");
  });

  it("answers Stop out of reach under the task, without asking or sending", async () => {
    const { client, node } = await linesFor((seeded) => [
      variant(seeded, 0, { currentRunStatus: "running" }),
    ]);
    const cancel = vi.spyOn(client, "cancelAssignment");
    const reachable = client.connection.getSnapshot();
    vi.spyOn(client.connection, "getSnapshot").mockReturnValue({
      ...reachable,
      network: "offline",
    });
    await act(async () =>
      node.querySelector<HTMLButtonElement>('[data-menu-action="stop"]')!.click(),
    );
    expect(
      node.querySelector("[data-confirm]"),
      "asked to confirm a Stop that can't go",
    ).toBeNull();
    expect(node.textContent).toContain("Not stopped. You're offline.");
    expect(cancel).not.toHaveBeenCalled();
  });
});

// Ways a group can fail on a phone: its count disagrees with its cards, a
// live group hides its members behind a tap, one that needs the reader is not
// said, or a task that ends is announced twice or not at all.
describe("tasks one turn handed out together, on a phone", () => {
  it("share a group that counts them and stands open while any is live", async () => {
    const { node } = await linesFor(
      (seeded) => [
        variant(seeded, 0, settled("completed")),
        variant(seeded, 1, { currentRunStatus: "waiting" }),
        variant(seeded, 2, { currentRunStatus: "running" }),
      ],
      (client, [, task]) => [asking(client, task!, "Which quarter should I use?")],
    );
    const head = node.querySelector("button[aria-expanded]")!;
    expect(head.getAttribute("aria-label")).toBe(
      "3 tasks: 1 asking, 1 working, 1 finished. Hide tasks",
    );
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(node.querySelectorAll('[data-menu-action="open"]')).toHaveLength(3);
    expect(
      [...node.querySelectorAll('button[aria-label$="Open the task"]')].map((line) =>
        line.getAttribute("aria-label"),
      ),
    ).toEqual([
      expect.stringMatching(/, Finished, .+\. Open the task$/u),
      expect.stringMatching(/, Asking, .+\. Open the task$/u),
      expect.stringMatching(/, Working, .+\. Open the task$/u),
    ]);
  });

  it("keeps a failed task visible until the reader closes the group", async () => {
    const { node } = await linesFor((seeded) => [
      variant(seeded, 0, settled("completed")),
      variant(seeded, 1, settled("failed")),
    ]);
    const head = node.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(head.getAttribute("aria-label")).toBe(
      "2 tasks: 1 finished, 1 couldn't finish. Hide tasks",
    );
    expect(node.querySelectorAll('button[aria-label$="Open the task"]')).toHaveLength(2);
    await act(async () => head.click());
    expect(node.querySelectorAll('button[aria-label$="Open the task"]')).toHaveLength(0);
  });

  it("start closed once all finish successfully, and open on a tap", async () => {
    const { node } = await linesFor((seeded) => [
      variant(seeded, 0, settled("completed")),
      variant(seeded, 1, settled("completed")),
    ]);
    const head = node.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(head.getAttribute("aria-label")).toBe("2 tasks: 2 finished. Show tasks");
    expect(node.querySelectorAll('button[aria-label$="Open the task"]')).toHaveLength(0);
    await act(async () => head.click());
    expect(node.querySelectorAll('button[aria-label$="Open the task"]')).toHaveLength(2);
  });

  it("says when one of them ends, once", async () => {
    const { tasks, update } = await linesFor((seeded) => [
      variant(seeded, 0, { currentRunStatus: "running" }),
      variant(seeded, 1, { currentRunStatus: "running" }),
    ]);
    const announce = vi.mocked(AccessibilityInfo.announceForAccessibility);
    announce.mockClear();
    await act(async () => update({ ...tasks[0]!, ...settled("failed") }));
    expect(announce.mock.calls).toEqual([[expect.stringMatching(/: Couldn’t finish$/)]]);
  });
});
