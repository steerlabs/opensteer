// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * What waits on the person: Home's card and the Needs you list. What can go wrong:
 * - Home shows a card while nothing waits, or the wrong request in it, or
 *   counts the one it shows among the "more";
 * - the card opens the task somewhere its notification would not, so the
 *   header rule breaks (a Back to Home, or a task piled behind another);
 * - a list row retargets a task already open instead of being pushed over the
 *   list, so Back skips the list;
 * - a list row draws a bare title, without the ask the person is to answer.
 */

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  state: { index: 0, routes: [] as { key?: string; name: string; params?: object }[] },
  snapshot: {} as Record<string, unknown>,
  /** Requests a connected agent works on, by request id. */
  agentRequests: new Set<string>(),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => <span>Loading</span>,
  Platform: { OS: "ios" },
  Pressable: (props: {
    accessibilityHint?: string;
    accessibilityLabel?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      data-hint={props.accessibilityHint}
      onClick={props.onPress}
    >
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-reanimated", () => ({ useReducedMotion: () => false }));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { reset: (payload: object) => ({ payload, type: "RESET" }) },
  StackActions: {
    pop: (count: number) => ({ payload: { count }, type: "POP" }),
    popToTop: () => ({ type: "POP_TO_TOP" }),
    push: (name: string, params?: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useNavigation: () => ({
    dispatch: harness.dispatch,
    getState: () => harness.state,
    navigate: () => {
      throw new Error("A list opens a task by an explicit push or top-level, never navigate.");
    },
  }),
}));
vi.mock("@opensteer/client/react", () => ({
  useHostSelector: (client: { getSnapshot: () => unknown }, select: (value: unknown) => unknown) =>
    select(client.getSnapshot()),
  useHostSnapshot: (client: { getSnapshot: () => unknown }) => ({ snapshot: client.getSnapshot() }),
}));
vi.mock("@opensteer/client/host", async (load) => ({
  ...(await load<typeof import("@opensteer/client/host")>()),
  needsYouAgentRequest: (request: { id: string }) =>
    harness.agentRequests.has(request.id)
      ? { agent: { initial: "C", providerId: "claude" }, listTitleParts: [], stop: null }
      : null,
  phoneSentence: () => "Claude asks",
  taskList: () => ({
    done: [],
    ready: [],
    working: [
      {
        threadId: "thr_listed",
        title: "Listed title",
        tone: "working",
      },
    ],
  }),
  threadInDirectory: () => null,
}));
vi.mock("../threads/task-row.js", () => ({
  setTaskDone: () => undefined,
  taskTextInset: 44,
  TaskRowView: (props: {
    ask: string;
    onOpen: (threadId: string) => void;
    row: { threadId: string; title: string; tone: string };
  }) => (
    <button data-task={props.row.tone} onClick={() => props.onOpen(props.row.threadId)}>
      {props.row.title} / {props.ask}
    </button>
  ),
}));
vi.mock("../thread/agent-session-hooks.js", () => ({ useSessionRow: () => null }));
vi.mock("../thread/connected-agent-line.js", () => ({
  ConnectedAgentLine: (props: { onOpen: () => void; title: string }) => (
    <button data-agent onClick={props.onOpen}>
      {props.title}
    </button>
  ),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/placeholder.js", () => ({ PlaceholderRows: () => null }));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null }));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
  useListContentInsets: () => ({ paddingBottom: 0, paddingLeft: 16, paddingRight: 16 }),
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => client,
}));

const client = {
  connection: { getSnapshot: () => ({ phase: "ready" }), subscribe: () => () => undefined },
  subscribe: () => () => undefined,
  getSnapshot: () => harness.snapshot,
  loadEarlierNeedsYou: vi.fn(async () => undefined),
};

const { NeedsYouCard, NeedsYouScreen } = await import("./needs-you.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  harness.dispatch.mockReset();
  harness.agentRequests = new Set();
  client.loadEarlierNeedsYou.mockClear();
});

const home = { key: "home", name: "Home", params: { deploymentId: "dep_1" } };

function entry(index: number, threadId = `thr_${index}`) {
  return {
    kind: "request",
    navigationThreadId: threadId,
    originThreadId: threadId,
    purpose: "task",
    request: {
      createdAt: "2026-11-29T10:00:00Z",
      id: `req_${index}`,
      originatingThreadId: threadId,
      presentation: { kind: "choice", title: `Approve step ${index}?` },
    },
    title: `Task ${index}`,
  };
}

/** The Host's page of what waits, `count` in all, of which these entries are read. */
function waiting(
  count: number,
  entries = Array.from({ length: Math.min(count, 3) }, (_, i) => entry(i + 1)),
) {
  harness.snapshot = {
    attentionSummaries: [],
    connection: "connected",
    needsYou: {
      count,
      entries,
      window: { byteCount: 0, hasMore: false, itemCount: entries.length, totalItems: count },
    },
    needsYouCount: count,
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

function press(container: HTMLElement, words: RegExp) {
  const target = [...container.querySelectorAll("button")].find((button) =>
    words.test(button.getAttribute("aria-label") ?? button.textContent ?? ""),
  );
  if (!target) throw new Error(`Nothing to press for ${words}: ${container.textContent ?? ""}`);
  act(() => target.click());
}

describe("Home's Needs-you card", () => {
  it("is not there while nothing waits", () => {
    waiting(0, []);
    expect(render(<NeedsYouCard client={client as never} deploymentId="dep_1" />).innerHTML).toBe(
      "",
    );
    harness.snapshot = { connection: "connected", needsYou: null, needsYouCount: 0 };
    expect(render(<NeedsYouCard client={client as never} deploymentId="dep_1" />).innerHTML).toBe(
      "",
    );
  });

  it("reads the page of what waits when the Host says something does", () => {
    harness.snapshot = { connection: "connected", needsYou: null, needsYouCount: 2 };
    render(<NeedsYouCard client={client as never} deploymentId="dep_1" />);
    expect(client.loadEarlierNeedsYou).toHaveBeenCalledOnce();
  });

  it("names the one request and opens its task at it top-level, as its notification would", () => {
    waiting(1);
    harness.state = { index: 0, routes: [home] };
    const container = render(<NeedsYouCard client={client as never} deploymentId="dep_1" />);
    expect(container.textContent).toContain("Task 1");
    expect(container.textContent).toContain("Approve step 1?");
    expect(container.textContent).not.toContain("1 of");
    expect(container.textContent).not.toContain("more");
    press(container, /^Needs you: Task 1, Approve step 1\?$/u);
    expect(harness.dispatch).toHaveBeenCalledWith({
      payload: {
        index: 1,
        routes: [
          home,
          {
            name: "Thread",
            params: { deploymentId: "dep_1", requestId: "req_1", threadId: "thr_1" },
          },
        ],
      },
      type: "RESET",
    });
  });

  it("says which of many it shows, and pushes the list for the rest", () => {
    waiting(7);
    harness.state = { index: 0, routes: [home] };
    const container = render(<NeedsYouCard client={client as never} deploymentId="dep_1" />);
    expect(container.textContent).toContain("1 of 7");
    expect(container.textContent).toContain("6 more need you");
    press(container, /^6 more need you$/u);
    expect(harness.dispatch).toHaveBeenCalledWith({
      payload: { name: "NeedsYou", params: { deploymentId: "dep_1" } },
      type: "PUSH",
    });
  });

  it("says one more in the singular", () => {
    waiting(2);
    const container = render(<NeedsYouCard client={client as never} deploymentId="dep_1" />);
    expect(container.textContent).toContain("1 of 2");
    expect(container.textContent).toContain("1 more needs you");
  });
});

describe("the Needs you list", () => {
  const route = { key: "needs-you", name: "NeedsYou", params: { deploymentId: "dep_1" } } as never;

  it("draws each request as its task's row with the ask, and pushes the task at it", () => {
    waiting(2, [entry(1), entry(2, "thr_listed")]);
    const container = render(<NeedsYouScreen route={route} />);
    const rows = [...container.querySelectorAll("[data-task]")];
    expect(rows.map((row) => row.textContent)).toEqual([
      "Task 1 / Approve step 1?",
      // A task the list has keeps its own row, marked as needing the reader.
      "Listed title / Approve step 2?",
    ]);
    expect(rows.every((row) => row.getAttribute("data-task") === "needs-you")).toBe(true);
    press(container, /^Listed title/u);
    expect(harness.dispatch).toHaveBeenCalledWith({
      payload: {
        name: "Thread",
        params: { deploymentId: "dep_1", requestId: "req_2", threadId: "thr_listed" },
      },
      type: "PUSH",
    });
  });

  it("keeps a connected agent's request on its own line, pushed the same way", () => {
    waiting(1);
    harness.agentRequests = new Set(["req_1"]);
    const container = render(<NeedsYouScreen route={route} />);
    expect(container.querySelector("[data-task]")).toBeNull();
    press(container, /^Claude asks$/u);
    expect(harness.dispatch).toHaveBeenCalledWith({
      payload: {
        name: "Thread",
        params: { deploymentId: "dep_1", requestId: "req_1", threadId: "thr_1" },
      },
      type: "PUSH",
    });
  });

  it("says when nothing needs the person", () => {
    waiting(0, []);
    expect(render(<NeedsYouScreen route={route} />).textContent).toContain("Nothing needs you.");
  });
});
