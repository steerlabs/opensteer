// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { phoneSentence, type SentencePart } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";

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

it("opens an earlier task found by title without anchoring to a message id", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  await client.load();
  const earlierThreadId = "thr_00000000-0000-4000-8000-000000009997";
  const messageThreadId = "thr_00000000-0000-4000-8000-000000009998";
  const search = vi.fn(async () => ({
    ok: true,
    data: {
      matches: [
        {
          byTitle: true as const,
          excerpt: "Latest reply",
          messageId: "msg_latest",
          threadId: earlierThreadId,
          title: "Compare ferry times",
        },
        {
          excerpt: "The ferry departs at nine",
          messageId: "msg_hit",
          threadId: messageThreadId,
          title: "Travel notes",
        },
      ],
    },
  }));
  Object.assign(client, { rpc: { "tasks.search": search } });
  const onOpenTask = vi.fn();
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () =>
      root.render(
        <TasksPane deploymentId="test" hostClient={client} query="ferry" onOpenTask={onOpenTask} />,
      ),
    );
    await vi.waitFor(() => expect(node.textContent).toContain("Compare ferry times"));

    const buttons = [...node.querySelectorAll("button")];
    const earlierRow = buttons.find((button) =>
      button.textContent?.includes("Compare ferry times"),
    );
    expect(earlierRow).toBeDefined();
    act(() => earlierRow!.click());
    expect(onOpenTask).toHaveBeenCalledExactlyOnceWith(earlierThreadId);

    onOpenTask.mockClear();
    const messageRow = buttons.find((button) => button.textContent?.includes("Travel notes"));
    expect(messageRow).toBeDefined();
    act(() => messageRow!.click());
    expect(onOpenTask).toHaveBeenCalledExactlyOnceWith(messageThreadId, "msg_hit");
  } finally {
    await act(async () => root.unmount());
    node.remove();
    client.dispose();
  }
});
