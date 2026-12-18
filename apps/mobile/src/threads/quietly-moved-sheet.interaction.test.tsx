// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

/*
 * The sheet of tasks just moved to Done is reached from the sidebar's "+N",
 * so a task opened from it is top-level, as one chosen in the sidebar: it
 * replaces what was over Home, never stacks behind the sheet with a Back.
 * Its bar is every sheet's: its title, how long the tasks lay still, and one Close.
 */

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  goBack: vi.fn(),
  state: { index: 0, routes: [] as { key?: string; name: string; params?: object }[] },
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: () => undefined },
  ActivityIndicator: () => null,
  Platform: { OS: "ios" },
  Pressable: (props: {
    accessibilityLabel?: string;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
  }) => (
    <button aria-label={props.accessibilityLabel} onClick={props.onPress}>
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { reset: (payload: object) => ({ payload, type: "RESET" }) },
  StackActions: {
    pop: (count: number) => ({ payload: { count }, type: "POP" }),
    popToTop: () => ({ type: "POP_TO_TOP" }),
  },
  useNavigation: () => ({
    dispatch: harness.dispatch,
    getState: () => harness.state,
    goBack: harness.goBack,
  }),
}));
vi.mock("@opensteer/client/react", () => ({
  useHostSnapshot: () => ({ snapshot: { quietTaskDays: 7 } }),
}));
vi.mock("@opensteer/client/host", async (load) => ({
  ...(await load<typeof import("@opensteer/client/host")>()),
  doneTaskList: () => null,
  quietlyMoved: () => [{ color: null, icon: null, threadId: "thr_quiet", title: "Old task" }],
  quietSeenScope: () => null,
  seenThroughOf: () => null,
}));
const attached = vi.hoisted(() => ({}));
vi.mock("../screens/deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => attached),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({ selection: { deploymentId: "dep_1", hostClient: {} } });
  return {
    useMobileClient: () => ({ quietSeen: { getSnapshot: () => null, see: () => undefined } }),
    useMobileSelector: (select: (value: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Notice: () => null,
  PrimaryButton: () => null,
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => null }));
vi.mock("./use-task-origins.js", () => ({ useTaskOrigins: () => new Map() }));
vi.mock("./task-row.js", () => ({ runTaskDone: vi.fn(), TaskDoneLine: () => null }));

const { QuietlyMovedScreen } = await import("./quietly-moved-sheet.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("opens a task top-level over Home, in place of what was there", () => {
  const home = { key: "home", name: "Home", params: { deploymentId: "dep_1" } };
  harness.state = {
    index: 2,
    routes: [
      home,
      { key: "task", name: "Thread", params: { deploymentId: "dep_1", threadId: "thr_a" } },
      { key: "sheet", name: "QuietlyMoved", params: { deploymentId: "dep_1" } },
    ],
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const route = { key: "sheet", name: "QuietlyMoved", params: { deploymentId: "dep_1" } } as never;
  act(() => root.render(<QuietlyMovedScreen route={route} />));
  const row = [...container.querySelectorAll("button")].find(
    // The name is isolated for bidirectional text, as `named` draws it.
    (button) => button.getAttribute("aria-label")?.replace(/[\u2068\u2069]/gu, "") === "Old task",
  );
  if (!row) throw new Error(`No row: ${container.innerHTML}`);
  act(() => row.click());
  // The reset leaves the sheet out: the task is never presented over it.
  expect(harness.goBack).not.toHaveBeenCalled();
  expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
    payload: {
      index: 1,
      routes: [home, { name: "Thread", params: { deploymentId: "dep_1", threadId: "thr_quiet" } }],
    },
    type: "RESET",
  });
  act(() => root.unmount());
});

it("draws the sheets' one bar and closes from it, moving nothing", () => {
  harness.dispatch.mockReset();
  harness.goBack.mockReset();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const route = { key: "sheet", name: "QuietlyMoved", params: { deploymentId: "dep_1" } } as never;
  act(() => root.render(<QuietlyMovedScreen route={route} />));
  const bar = container.querySelector('[data-testid="sheet-bar"]')!;
  expect(bar.querySelector("h1")?.textContent).toBe("Moved to Done for you");
  expect(bar.querySelector("p")?.textContent).toBe("No activity in 7 days");
  const closes = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Close"]');
  expect(closes).toHaveLength(1);
  act(() => closes[0]!.click());
  expect(harness.goBack).toHaveBeenCalledOnce();
  expect(harness.dispatch).not.toHaveBeenCalled();
  act(() => root.unmount());
});
