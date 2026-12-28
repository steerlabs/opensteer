// @vitest-environment happy-dom
import type { HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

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
  Pressable: (props: { children?: ReactNode; onPress?: () => void }) => (
    <button onClick={props.onPress}>{props.children}</button>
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
  TaskRowView: ({ row }: { row: { title: string } }) => <span data-task>{row.title}</span>,
  taskTextInset: 12,
  taskTime: () => "",
}));

import { TasksPane } from "./tasks-pane.js";

it("follows the same searching, empty, and failure search states on mobile", async () => {
  type SearchResult = Awaited<ReturnType<HostClient["rpc"]["tasks.search"]>>;
  let resolveSearch!: (value: SearchResult) => void;
  let rejectSearch!: (error: Error) => void;
  const searchRpc = vi.fn(
    ({ query }: { readonly query: string }) =>
      new Promise<SearchResult>((resolve, reject) => {
        if (query === "offlineword") rejectSearch = reject;
        else resolveSearch = resolve;
      }),
  );

  const client = new MockHostClient({ latencyMs: 0 });
  const base = client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...base,
    session: "authenticated",
    activeTasks: [],
    doneTasks: {},
    tasks: {
      entries: [],
      window: { byteCount: 0, itemCount: 0, totalItems: 0, hasMore: false, nextBefore: null },
    },
  });
  Object.defineProperty(client.rpc, "tasks.search", { value: searchRpc });

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (query: string) =>
    act(async () =>
      root.render(
        <TasksPane
          deploymentId="test"
          hostClient={client}
          onOpenTask={() => undefined}
          query={query}
        />,
      ),
    );

  try {
    await render("deductible");
    expect(container.textContent).toContain("Searching messages for “deductible”…");
    await vi.waitFor(() => expect(searchRpc).toHaveBeenCalledTimes(1));
    expect(container.textContent).toContain("Searching messages for “deductible”…");

    await act(async () => {
      resolveSearch({
        ok: true,
        data: {
          matches: [
            {
              threadId: createId("thread"),
              messageId: createId("message"),
              title: "Health insurance",
              excerpt: "Your deductible for 2026 is $1,500.",
            },
          ],
        },
      });
    });
    expect(container.textContent).toContain("Your deductible for 2026 is $1,500.");

    await render("unmatchedword");
    expect(container.textContent).toContain("Searching messages for “unmatchedword”…");
    await vi.waitFor(() => expect(searchRpc).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolveSearch({ ok: true, data: { matches: [] } });
    });
    expect(container.textContent).toContain("No tasks match “unmatchedword”.");

    await render("offlineword");
    await vi.waitFor(() => expect(searchRpc).toHaveBeenCalledTimes(3));
    await act(async () => {
      rejectSearch(new Error("offline"));
    });
    expect(container.textContent).toContain(
      "No matches in loaded tasks for “offlineword”. Couldn’t search messages.",
    );
  } finally {
    act(() => root.unmount());
    container.remove();
    client.dispose();
  }
});
