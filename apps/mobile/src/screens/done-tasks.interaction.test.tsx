// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

/*
 * A task opened from the Done page is pushed over it, so Back returns to the
 * page. Navigating to "Thread" could retarget a task already open behind the
 * page instead, and Back would skip it.
 */

const harness = vi.hoisted(() => ({ dispatch: vi.fn() }));

vi.mock("react-native", () => ({
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params?: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useIsFocused: () => true,
  useNavigation: () => ({
    dispatch: harness.dispatch,
    navigate: () => {
      throw new Error("Done opens a task by an explicit push, never navigate.");
    },
  }),
}));
vi.mock("@opensteer/client/react", () => ({ useHostSelector: () => null }));
vi.mock("../threads/tasks-pane.js", () => ({
  TasksPane: (props: { onOpenTask: (threadId: string) => void }) => (
    <button onClick={() => props.onOpenTask("thr_done")}>Done task</button>
  ),
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileClient: () => ({ quietSeen: { see: () => undefined } }),
}));
vi.mock("../ui/connection-gate.js", () => ({
  Gated: (props: { children?: ReactNode; gate: ReactNode }) => props.gate ?? props.children,
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => ({}),
}));

const { DoneTasksScreen } = await import("./done-tasks.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("pushes a task opened from Done over the page", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const route = { key: "done", name: "DoneTasks", params: { deploymentId: "dep_1" } } as never;
  act(() => root.render(<DoneTasksScreen route={route} />));
  act(() => container.querySelector("button")!.click());
  expect(harness.dispatch).toHaveBeenCalledWith({
    payload: { name: "Thread", params: { deploymentId: "dep_1", threadId: "thr_done" } },
    type: "PUSH",
  });
  act(() => root.unmount());
});
