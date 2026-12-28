// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { mainDoneTasks, taskList, phoneSentence, type SentencePart } from "@opensteer/client/host";
import { MockHostClient, mockConnectedAgents } from "@opensteer/client/mock";

vi.mock("react-native-reanimated", async () => ({
  default: { FlatList: (await import("react-native")).FlatList },
}));
vi.mock("../ui/mobile-client-context.js", async () => {
  const { createCollapsedTaskGroups } = await import("../client/collapsed-task-groups.js");
  const { MemoryPrivateFilesystem } = await import("@opensteer/client/test-support");
  const collapsedTaskGroups = createCollapsedTaskGroups(
    new MemoryPrivateFilesystem(),
    "/groups.json",
  );
  return { useMobileClient: () => ({ collapsedTaskGroups }) };
});
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../ui/motion.js", () => ({ move: undefined }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@opensteer/client/react", async (load) => ({
  ...(await load<typeof import("@opensteer/client/react")>()),
  useClientConnection: () => ({ readyRevision: 1 }),
  useHostSnapshot: (client: { getSnapshot: () => unknown }) => ({
    snapshot: client.getSnapshot(),
  }),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "26" },
  ActivityIndicator: () => <span>Loading</span>,
  FlatList: (props: {
    data: readonly unknown[];
    renderItem: (input: { item: unknown }) => ReactNode;
    ListFooterComponent?: ReactNode;
    ListHeaderComponent?: ReactNode;
  }) => (
    <div>
      {props.ListHeaderComponent}
      {props.data.map((item, index) => (
        <div key={index}>{props.renderItem({ item })}</div>
      ))}
      {props.ListFooterComponent}
    </div>
  ),
  Pressable: (props: {
    accessibilityLabel?: string;
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button aria-label={props.accessibilityLabel} disabled={props.disabled} onClick={props.onPress}>
      {props.children}
    </button>
  ),
  RefreshControl: () => null,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  SectionLabel: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));
vi.mock(
  "../../modules/context-menu/index.js",
  () => import("../../test-support/context-menu-mock.js"),
);
vi.mock("../ui/placeholder.js", () => ({ PlaceholderRows: () => null }));
vi.mock("../ui/connection-live.js", () => ({ refreshNow: vi.fn(), useShowsLive: () => true }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaFrame: () => ({ width: 390 }) }));
vi.mock("../ui/screen.js", () => ({
  useListContentInsets: () => ({ paddingLeft: 16, paddingRight: 16, paddingBottom: 32 }),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("./task-row.js", () => ({
  AskingDot: () => null,
  PlainMark: () => null,
  setTaskDone: vi.fn(),
  TaskRowView: ({ row, origin }: { row: { title: string }; origin?: readonly SentencePart[] }) => (
    <span data-task>
      {row.title}
      {origin ? <span data-origin>{phoneSentence(origin)}</span> : null}
    </span>
  ),
  taskTextInset: 12,
  taskTime: () => "",
}));
import { TasksPane } from "./tasks-pane.js";

it("keeps search pagination available without claiming unread pages have no matches", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const snapshot = client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...snapshot,
    session: "authenticated",
    tasks: {
      entries: [],
      window: { byteCount: 0, itemCount: 0, totalItems: 1, hasMore: true, nextBefore: "more" },
    },
  });
  const loadMore = vi.spyOn(client, "loadEarlierTasks").mockResolvedValue();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <TasksPane
          deploymentId="test"
          hostClient={client}
          onOpenTask={() => undefined}
          query="older task"
        />,
      ),
    );
    await vi.waitFor(() => expect(container.textContent).toContain("No matches in loaded tasks"));
    expect(container.textContent).not.toContain("No tasks match");
    const more = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Show more",
    );
    expect(more).toBeDefined();
    await act(async () => more?.click());
    expect(loadMore).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("offers older Done rows without calling a partial list empty", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...client.getSnapshot(),
    doneTasks: {
      [mainDoneTasks]: {
        entries: [],
        window: { byteCount: 0, itemCount: 0, totalItems: 4, hasMore: true, nextBefore: "more" },
      },
    },
  });
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    await act(async () =>
      root.render(
        <TasksPane
          deploymentId="test"
          done
          hostClient={client}
          onOpenTask={() => undefined}
          query=""
        />,
      ),
    );
    expect(node.textContent).toContain("Show more");
    expect(node.textContent).not.toContain("Nothing in Done yet.");
  } finally {
    act(() => root.unmount());
    client.dispose();
  }
});

it("moves a task only when a person asks it for something", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  const base = client.getSnapshot();
  const template = base.tasks!.entries[0]!;
  const a = {
    ...template,
    thread: {
      ...template.thread,
      id: "thr_00000000-0000-4000-8000-000000009998",
      title: "Older",
      status: "idle" as const,
      doneAt: null,
      askedAt: "2026-10-01T00:00:00Z",
      updatedAt: "2026-10-01T00:00:00Z",
    },
  };
  const b = {
    ...a,
    thread: {
      ...a.thread,
      id: "thr_00000000-0000-4000-8000-000000009999",
      title: "Newer",
      askedAt: "2026-10-02T00:00:00Z",
      updatedAt: "2026-10-02T00:00:00Z",
    },
  };
  let entries = [a, b];
  vi.spyOn(client, "getSnapshot").mockImplementation(() => ({
    ...base,
    activeTasks: [],
    threads: [],
    threadVisits: {},
    tasks: { ...base.tasks!, entries },
  }));
  const node = document.createElement("div");
  const root = createRoot(node);
  const render = () =>
    root.render(
      <TasksPane deploymentId="test" hostClient={client} query="" onOpenTask={() => {}} />,
    );
  try {
    await act(async () => render());
    expect([...node.querySelectorAll("[data-task]")].map((row) => row.textContent)).toEqual([
      "Newer",
      "Older",
    ]);
    // Its agent replying, renaming it or changing its model updates it, but nobody asked.
    entries = [{ ...a, thread: { ...a.thread, updatedAt: "2026-10-03T00:00:00Z" } }, b];
    await act(async () => render());
    expect([...node.querySelectorAll("[data-task]")].map((row) => row.textContent)).toEqual([
      "Newer",
      "Older",
    ]);
    entries = [{ ...a, thread: { ...a.thread, askedAt: "2026-10-04T00:00:00Z" } }, b];
    await act(async () => render());
    expect([...node.querySelectorAll("[data-task]")].map((row) => row.textContent)).toEqual([
      "Older",
      "Newer",
    ]);
  } finally {
    await act(async () => root.unmount());
    client.dispose();
  }
});

it("keeps direct tasks out of Tasks, keeps them searchable, and names a person's task origin", async () => {
  const seeded = mockConnectedAgents("seeded");
  const client = new MockHostClient({ ...seeded, latencyMs: 0 });
  client.mockAgentWork({ livePanel: "three" });
  const claude = seeded.connections.find(({ label }) => label === "Claude")!;
  client.mockStartedTask(claude.id, "Summarize the reading");
  const node = document.createElement("div");
  const root = createRoot(node);
  const draw = (query: string) =>
    act(async () =>
      root.render(
        <TasksPane deploymentId="test" hostClient={client} query={query} onOpenTask={() => {}} />,
      ),
    );
  try {
    await draw("");
    await vi.waitFor(() =>
      expect(node.querySelector("[data-origin]")?.textContent).toBe("started by Claude"),
    );
    expect(node.textContent).toContain("Summarize the reading");
    expect(node.textContent).not.toContain("Find flights to Lisbon");
    await draw("Find flights to Lisbon");
    expect(node.textContent).toContain("Find flights to Lisbon");
  } finally {
    await act(async () => root.unmount());
    client.dispose();
  }
});

it("finds a finished task that only the Done list holds", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  await client.loadDoneTasks();
  const base = client.getSnapshot();
  const held = base.tasks!.entries[0]!;
  const threadId = "thr_00000000-0000-4000-8000-000000009997";
  const title = "Compare ferry times";
  const thread = {
    ...held.thread,
    id: threadId,
    title,
    status: "idle" as const,
    doneAt: "2026-10-01T00:00:00Z",
  };
  const done = base.doneTasks[mainDoneTasks]!;
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...base,
    doneTasks: { ...base.doneTasks, [mainDoneTasks]: { ...done, entries: [{ ...held, thread }] } },
  });
  const search = vi.fn(async () => ({
    ok: true,
    data: { matches: [{ byTitle: true, excerpt: "", messageId: "m1", threadId, title }] },
  }));
  Object.assign(client, { rpc: { "tasks.search": search } });
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    await act(async () =>
      root.render(
        <TasksPane deploymentId="test" hostClient={client} query="ferry" onOpenTask={() => {}} />,
      ),
    );
    await vi.waitFor(() => expect(search).toHaveBeenCalled());
    await act(async () => undefined);
    expect(node.textContent).toContain(title);
  } finally {
    act(() => root.unmount());
    client.dispose();
  }
});

it("opens only groups with matches and restores the collapsed list after search", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const sales = await client.createTaskGroup("Sales");
  await client.createTaskGroup("Hiring");
  const first = taskList(client.getSnapshot()).open.find((row) => !row.done)!;
  await client.placeTask(first.threadId, { pinned: false, groupId: sales, after: null });
  const node = document.createElement("div");
  const root = createRoot(node);
  const draw = (query: string) =>
    act(async () =>
      root.render(
        <TasksPane deploymentId="test" hostClient={client} query={query} onOpenTask={() => {}} />,
      ),
    );
  try {
    await draw("");
    expect(node.textContent).toContain("Hiring");
    expect(node.textContent).toContain("No open tasks");
    const header = node.querySelector<HTMLButtonElement>('[aria-label^="Sales, 1 task"]')!;
    expect(header.parentElement?.lastElementChild?.getAttribute("aria-label")).toBe(
      "New task in Sales",
    );
    act(() => header.click());
    expect(node.textContent).not.toContain(first.title);
    await draw(first.title);
    expect(node.textContent).toContain(first.title);
    expect(node.textContent).toContain("Sales");
    expect(node.textContent).not.toContain("Hiring");
    await draw("sales");
    expect(node.textContent).toContain(first.title);
    await draw("");
    expect(node.textContent).not.toContain(first.title);
    expect(node.textContent).toContain("Hiring");
  } finally {
    act(() => root.unmount());
    client.dispose();
  }
});

it("lists a pinned group under Pinned, before Tasks, and finds its tasks there", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const [first, second, third] = taskList(client.getSnapshot()).open.filter((row) => !row.done);
  const sales = await client.createTaskGroup("Sales", first!.threadId);
  await client.placeTask(second!.threadId, { pinned: true, after: null });
  await client.moveTaskGroup(sales, { pinned: true, after: second!.threadId });
  const node = document.createElement("div");
  const root = createRoot(node);
  const draw = (query: string) =>
    act(async () =>
      root.render(
        <TasksPane deploymentId="test" hostClient={client} query={query} onOpenTask={() => {}} />,
      ),
    );
  const place = (words: string) => node.textContent!.indexOf(words);
  try {
    await draw("");
    const drawn = ["Pinned", second!.title, "Sales", first!.title, "Tasks", third!.title];
    expect(drawn.filter((words) => place(words) < 0)).toEqual([]);
    expect([...drawn].sort((a, b) => place(a) - place(b))).toEqual(drawn);
    await draw(first!.title);
    expect(node.textContent).toContain("Sales");
    expect(place("Pinned")).toBeLessThan(place(first!.title));
    expect(node.textContent).not.toContain("Tasks");
  } finally {
    act(() => root.unmount());
    client.dispose();
  }
});
